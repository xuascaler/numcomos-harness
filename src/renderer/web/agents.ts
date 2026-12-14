import { AgentDraftErrorCode, type AgentDraftStreamChunk, type GenerateAgentDraftRequest, type GenerateAgentDraftResult } from '../../shared/agent/draft';
import type { AgentModelSelection } from '../../shared/agent/modelSelection';
import type { ExpertCatalog, ExpertUpgradeStatus, PresetAgent } from '../../shared/agent/presets';
import { AgentRoute } from '../../web/agent/constants';
import { agentEvents } from '../../web/stream';
import { EXPERT_QUERY, ExpertAction, type WorkspaceAgent, WORKSPACES_ROUTE } from '../../web/workspaces/constants';
import { apiFetch, apiJson, postJson, setAgentDirectory, setDefaultDirectory } from './api';

function present(agent: WorkspaceAgent) {
  setAgentDirectory(agent.id, agent.workingDirectory);
  // The original agent editor expects an empty value for inherited folders.
  return { ...agent, workingDirectory: agent.configuredDirectory ?? agent.workingDirectory ?? '' };
}
export async function listAgents() {
  const catalog = await apiJson<{ agents: WorkspaceAgent[]; defaultDirectory: string }>(WORKSPACES_ROUTE);
  setDefaultDirectory(catalog.defaultDirectory);
  return catalog.agents.map(present);
}
async function change(data: Partial<WorkspaceAgent>, method: string) {
  const { agent } = await apiJson<{ agent: WorkspaceAgent }>(WORKSPACES_ROUTE, { ...postJson(data), method });
  return present(agent);
}

function expert<T>(action: ExpertAction, input: object = {}) {
  return apiJson<T>(WORKSPACES_ROUTE + '?' + new URLSearchParams({ [EXPERT_QUERY]: action }), postJson(input));
}

const drafts = new Map<string, AbortController>();
const previews = new Set<(chunk: AgentDraftStreamChunk) => void>();

const changes = new Set<() => void>();
export const notifyAgentsChanged = () => changes.forEach(listener => listener());
export const agents = {
  onChanged(listener: () => void) { changes.add(listener); return () => { changes.delete(listener); }; },
  onDraftChunk: (listener: (chunk: AgentDraftStreamChunk) => void) => {
    previews.add(listener);
    return () => { previews.delete(listener); };
  },
  cancelDraft: async (id: string) => {
    const controller = drafts.get(id);
    controller?.abort();
    return !!controller;
  },
  async generateDraft(input: GenerateAgentDraftRequest): Promise<GenerateAgentDraftResult> {
    const requestId = input.requestId ?? crypto.randomUUID();
    const controller = new AbortController();
    drafts.set(requestId, controller);
    try {
      const response = await apiFetch(AgentRoute.Draft, { ...postJson(input), signal: controller.signal });
      if (!response.ok || !response.body) throw new Error();
      for await (const value of agentEvents(response.body)) {
        const { result, preview } = value as { result?: GenerateAgentDraftResult; preview?: AgentDraftStreamChunk };
        if (result) return result;
        if (preview) for (const listener of previews) listener({ ...preview, requestId });
      }
      throw new Error();
    } catch {
      return { success: false, errorCode: controller.signal.aborted ? AgentDraftErrorCode.Cancelled : AgentDraftErrorCode.RequestFailed, error: '' };
    } finally { drafts.delete(requestId); }
  },
  list: listAgents,
  create: (input: Partial<WorkspaceAgent>) => change(input, 'POST'),
  update: (id: string, data: Partial<WorkspaceAgent>) => change({ ...data, id }, 'PATCH'),
  delete: async (id: string) => {
    const { ok } = await apiJson<{ ok: boolean }>(WORKSPACES_ROUTE, { ...postJson({ id }), method: 'DELETE' });
    if (ok) setAgentDirectory(id);
    return ok;
  },
  get: async (id: string) => (await listAgents()).find(agent => agent.id === id),
  presets: () => expert<PresetAgent[]>(ExpertAction.Presets),
  presetTemplates: () => expert<PresetAgent[]>(ExpertAction.Templates),
  expertCatalog: (open = false) => expert<ExpertCatalog>(ExpertAction.Catalog, { open }),
  addPreset: async (id: string, modelSelection?: AgentModelSelection) =>
    present(await expert<WorkspaceAgent>(ExpertAction.Install, { id, modelSelection })),
  upgradePreset: (id: string, revision: number) => expert<ExpertUpgradeStatus>(ExpertAction.Upgrade, { id, revision }),
  dismissPresetUpdate: (id: string, revision: number) => expert<boolean>(ExpertAction.Dismiss, { id, revision }),
  isExpertBusy: (id: string) => expert<boolean>(ExpertAction.Busy, { id }),
  reorder: async (ids: string[]) => (await expert<WorkspaceAgent[]>(ExpertAction.Reorder, { ids })).map(present),
};
