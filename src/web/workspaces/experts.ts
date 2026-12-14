import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AgentManager, type AgentStorePort } from '../../main/agentManager';
import type { Agent, CreateAgentRequest } from '../../main/coworkStore';
import {
  pickChangedAgentPersona, replaceAgentPersonaForUpgrade, seedAgentPersonaFiles, writeAgentPersonaFiles,
} from '../../main/libs/agentPersonaFiles';
import { ExpertStore } from '../../main/libs/expertStore';
import { presetToCreateRequest } from '../../main/presetAgents';
import { AgentId, AgentOwnerKind, AgentSource } from '../../shared/agent/constants';
import { parseExpertCatalog } from '../../shared/agent/expertCatalogValidation';
import { parseAgentModelSelection } from '../../shared/agent/modelSelection';
import {
  type ExpertCatalog, ExpertCatalogSchemaVersion, ExpertUpgradeStatus, hasExpertUpdate, PUBLIC_EXPERT_STORE_URL,
} from '../../shared/agent/presets';
import { EXPERT_QUERY, ExpertAction, type WorkspaceAgent } from './constants';
import { safeDirectory } from './paths';
import type { createRegistry } from './registry';

type Registry = ReturnType<typeof createRegistry>;
type Profile = WorkspaceAgent & Agent;
const asProfile = (item: WorkspaceAgent): Profile => ({ ...item, workingDirectory: item.workingDirectory || '' });

export function createExperts(registry: Registry, dataDir: string, busy: (id: string) => boolean,
  localCatalog = process.env.LOBSTER_WEB_EXPERT_CATALOG) {
  const store = new ExpertStore({
    cacheDirectory: join(dataDir, 'expert-store'),
    getEndpoint: () => PUBLIC_EXPERT_STORE_URL,
  });
  // Background sidebar checks must not initiate an external catalog download.
  let opened = false;
  async function catalog(): Promise<ExpertCatalog> {
    if (localCatalog) return parseExpertCatalog(JSON.parse(await readFile(localCatalog, 'utf8')));
    if (!opened) return { schemaVersion: ExpertCatalogSchemaVersion, version: '', categories: [], experts: [], scenarios: [] };
    return store.getCatalog();
  }
  const workspace = (id: string) => safeDirectory(dataDir, 'workspaces/' + id, true);
  const get = (id: string) => {
    const row = registry.find(id);
    return row ? asProfile(row) : null;
  };
  const check = (id: string) => {
    const previous = get(id);
    if (!previous) throw new TypeError('Unknown agent');
    return previous;
  };
  const save = (input: Record<string, unknown>, previous?: Profile) => {
    const row = asProfile(registry.save(input, previous));
    if (row.id !== AgentId.Main) {
      if (!previous) seedAgentPersonaFiles(workspace(row.id), row);
      else {
        const changes = pickChangedAgentPersona(previous, row);
        if (Object.keys(changes).length) writeAgentPersonaFiles(workspace(row.id), changes);
      }
    }
    return row;
  };
  const port: AgentStorePort = {
    getAgent: get, getVisibleAgent: get, assertAgentAccess: check,
    listVisibleAgents: () => registry.list().map(asProfile),
    agentOwnership: { get(id) {
      const row = get(id);
      return row && { agentId: id, owner: null, ownerKind: AgentOwnerKind.Anonymous, cloudSyncEnabled: false,
        version: String(row.updatedAt), createdAt: row.createdAt, updatedAt: row.updatedAt, deletedAt: null };
    } },
    createAgent: input => save({ ...input }),
    updateAgent: (id, patch) => {
      const previous = check(id);
      return save({ ...patch, ...(patch.icon !== undefined && patch.icon !== previous.icon ? { iconCustomized: true } : {}) }, previous);
    },
    reorderAgents: ids => { registry.reorder(ids); return registry.list().map(asProfile); },
    deleteAgent: id => id !== AgentId.Main && !!registry.archive(id).changes,
    updatePresetAgentAvatar: (id, icon) => save({ icon }, check(id)),
  };
  const manager = new AgentManager(port, catalog);
  const profile = (input: Record<string, unknown>, previous?: WorkspaceAgent) => {
    if (previous) {
      const updated = manager.updateAgent(previous.id, input);
      if (!updated) throw new TypeError('Unknown agent');
      return check(updated.id);
    }
    if (typeof input.name !== 'string') throw new TypeError();
    return check(manager.createAgent({ ...input, name: input.name } as CreateAgentRequest).id);
  };
  async function upgrade(id: string, revision: number) {
    const available = await manager.getExpertCatalog();
    const agent = check(id);
    if (agent.id === AgentId.Main || agent.source !== AgentSource.Preset) return ExpertUpgradeStatus.Unavailable;
    const preset = available.experts.find(entry => entry.id === agent.presetId);
    if (!preset?.revision || preset.revision !== revision) return ExpertUpgradeStatus.Unavailable;
    if (agent.presetRevision === revision) return ExpertUpgradeStatus.Updated;
    if (!hasExpertUpdate(agent.presetRevision, revision)) return ExpertUpgradeStatus.Unavailable;
    if (busy(id)) return ExpertUpgradeStatus.Busy;
    const defaults = presetToCreateRequest(preset);
    const rollback = replaceAgentPersonaForUpgrade(workspace(id), defaults);
    try {
      registry.save({ ...defaults, iconCustomized: false, dismissedPresetRevision: undefined }, agent);
      return ExpertUpgradeStatus.Updated;
    } catch (error) { rollback(); throw error; }
  }

  async function request(req: Request) {
    const action = new URL(req.url).searchParams.get(EXPERT_QUERY);
    const fail = () => Response.json({ error: 'INVALID_EXPERT_REQUEST' }, { status: 400 });
    if (req.method !== 'POST') return fail();
    try {
      const body = await req.json();
      const { id, revision } = body;
      switch (action) {
        case ExpertAction.Catalog:
          opened ||= body.open === true;
          return Response.json(await manager.getExpertCatalog());
        case ExpertAction.Presets: return Response.json(await manager.getPresetAgents());
        case ExpertAction.Templates: return Response.json(await manager.getAllPresetAgents());
        case ExpertAction.Reorder:
          if (!Array.isArray(body.ids) || body.ids.some((value: unknown) => typeof value !== 'string')) return fail();
          return Response.json(manager.reorderAgents(body.ids));
        case ExpertAction.Install: {
          if (typeof id !== 'string') return fail();
          const selection = parseAgentModelSelection(body.modelSelection);
          const agent = await manager.addPresetAgent(id, selection?.model, selection?.thinkingLevel);
          return agent ? Response.json(agent) : fail();
        }
        case ExpertAction.Busy: return Response.json(busy(check(id).id));
        case ExpertAction.Upgrade: return Response.json(await upgrade(id, revision));
        case ExpertAction.Dismiss: {
          const agent = check(id);
          if (agent.source !== AgentSource.Preset || !Number.isSafeInteger(revision) || revision <= 0) return fail();
          registry.save({ dismissedPresetRevision: revision }, agent);
          return Response.json(true);
        }
        default: return fail();
      }
    } catch { return fail(); }
  }
  return { request, profile, manager };
}
