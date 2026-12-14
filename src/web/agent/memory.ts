import { join } from 'node:path';

import { LobsterMemoryService, WorkspaceFileName } from '../../main/memory/lobsterMemoryService';
import {
  createManagedMemoryEntry, deleteManagedMemoryEntries, getManagedMemoryStats, listManagedMemoryEntries,
  readManagedMemoryRaw, updateManagedMemoryEntry, writeManagedMemoryRaw,
} from '../../main/memory/memoryManagementService';
import { CoworkMemoryStatusFilter } from '../../shared/cowork/constants';
import { safeOutputPath } from '../workspaces/paths';
import { AgentError, AgentRoute } from './constants';
import type { SessionStore } from './store';

const Method = { Read: 'GET', Create: 'POST', Update: 'PATCH', Delete: 'DELETE' } as const;
const invalid = () => Response.json({ success: false, error: AgentError.InvalidInput }, { status: 400 });
const ok = (response: object = {}) => Response.json({ success: true, ...response });

// Native DSH children run on the parent host. Resolve each memory request
// against the specialist's own workspace, as when it runs a standalone chat.
class WorkspaceMemory extends LobsterMemoryService {
  constructor(private readonly session: SessionStore) {
    super(join(session.options.sharedDataDir ?? session.options.dataDir, 'workspaces'));
  }

  override getAgentWorkspaceDir(id = 'main') {
    const { agentId, agentDataDir, listAgents } = this.session.options;
    if (!agentDataDir || id === agentId) return super.getAgentWorkspaceDir(id);
    if (!listAgents?.().some(profile => profile.enabled && profile.id === id)) throw new Error(AgentError.InvalidInput);
    return join(agentDataDir(id), 'workspaces', id);
  }
}

/** Cowork memory and persona files are kept out of the document workspace. */
export class AgentMemory {
  readonly service: LobsterMemoryService;
  constructor(private readonly store: SessionStore) {
    this.service = new WorkspaceMemory(store);
    this.service.ensureAgentWorkspace(store.options.agentId);
    store.db.exec('CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
  }

  get enabled() {
    const row = this.store.db.prepare("SELECT value FROM preferences WHERE key='memoryEnabled'").get() as { value: number } | undefined;
    return row?.value !== 0;
  }

  async handle(request: Request): Promise<Response> {
    const { pathname: path, searchParams: params } = new URL(request.url);
    const { agentId } = this.store.options;
    const { method } = request;
    const service = this.service;
    try {
      const input = method === Method.Read ? {} : await request.json();
      if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
      if (path === AgentRoute.MemoryEnabled) {
        if (method === Method.Update && typeof input.enabled === 'boolean') {
          this.store.db.prepare("INSERT OR REPLACE INTO preferences(key,value) VALUES('memoryEnabled',?)")
            .run(Number(input.enabled));
        } else if (method !== Method.Read) return invalid();
        return ok({ enabled: this.enabled });
      }
      const dir = service.getAgentWorkspaceDir(agentId);
      if (path === AgentRoute.Persona) {
        const filename = params.get('filename') as WorkspaceFileName;
        if (!Object.values(WorkspaceFileName).includes(filename)) return invalid();
        safeOutputPath(dir, filename);
        if (method === Method.Read) return ok({ content: service.readWorkspaceFile(agentId, filename) });
        if (method !== Method.Create || typeof input.content !== 'string') return invalid();
        service.writeWorkspaceFile(agentId, filename, input.content);
        return ok();
      }
      safeOutputPath(dir, WorkspaceFileName.Memory);
      if (path === AgentRoute.MemoryStats && method === Method.Read) {
        return ok({ stats: getManagedMemoryStats(service, null, { agentId }) });
      }
      if (path === AgentRoute.MemoryRaw) {
        if (method === Method.Read) return ok({ content: readManagedMemoryRaw(service, { agentId }) });
        if (method !== Method.Create || typeof input.content !== 'string') return invalid();
        writeManagedMemoryRaw(service, { agentId, content: input.content });
        return ok();
      }
      if (path !== AgentRoute.Memory) return invalid();
      if (method === Method.Read) {
        const status = (params.get('status') || CoworkMemoryStatusFilter.All) as CoworkMemoryStatusFilter;
        if (!Object.values(CoworkMemoryStatusFilter).includes(status)) return invalid();
        return ok({ entries: listManagedMemoryEntries(service, null, {
          agentId, query: params.get('query') ?? '', status,
          limit: Number(params.get('limit')) || undefined, offset: Number(params.get('offset')) || 0,
        }) });
      }
      if (method === Method.Delete) {
        const ids = input.ids;
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) return invalid();
        return ok({ deletedCount: deleteManagedMemoryEntries(service, null, { agentId, ids }) });
      }
      const { text, section, id } = input;
      if (typeof text !== 'string' || !text.trim() || (section !== undefined && typeof section !== 'string')) return invalid();
      if (method === Method.Create) return ok({ entry: createManagedMemoryEntry(service, null, { agentId, text, section }) });
      if (method === Method.Update && typeof id === 'string') {
        const entry = updateManagedMemoryEntry(service, null, { agentId, id, text });
        return entry ? ok({ entry }) : invalid();
      }
    } catch {
      return invalid();
    }
    return invalid();
  }
}
