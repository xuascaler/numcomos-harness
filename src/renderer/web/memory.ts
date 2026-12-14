import { AgentRoute } from '../../web/agent/constants';
import { apiJson, postJson } from './api';

type MemoryBridge = Pick<Window['electron']['cowork'],
  'listMemoryEntries' | 'createMemoryEntry' | 'updateMemoryEntry' | 'deleteMemoryEntry' | 'deleteMemoryEntries'
  | 'getMemoryStats' | 'readMemoryFileRaw' | 'writeMemoryFileRaw' | 'readBootstrapFile' | 'writeBootstrapFile'>;

const personaPath = (filename: string) => AgentRoute.Persona + '?' + new URLSearchParams({ filename });
const remove = (ids: string[], agentId?: string) =>
  apiJson<{ success: boolean; deletedCount?: number }>(AgentRoute.Memory,
    { ...postJson({ ids }), method: 'DELETE' }, agentId);

export const memory: MemoryBridge = {
  listMemoryEntries: ({ agentId, ...input } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return apiJson(AgentRoute.Memory + '?' + params, {}, agentId);
  },
  createMemoryEntry: ({ agentId, ...input }) => apiJson(AgentRoute.Memory, postJson(input), agentId),
  updateMemoryEntry: ({ agentId, ...input }) =>
    apiJson(AgentRoute.Memory, { ...postJson(input), method: 'PATCH' }, agentId),
  deleteMemoryEntry: ({ agentId, id }) => remove([id], agentId),
  deleteMemoryEntries: ({ agentId, ids }) => remove(ids, agentId),
  getMemoryStats: (options = {}) => apiJson(AgentRoute.MemoryStats, {}, options.agentId),
  readMemoryFileRaw: (options = {}) => apiJson(AgentRoute.MemoryRaw, {}, options.agentId),
  writeMemoryFileRaw: ({ agentId, content }) => apiJson(AgentRoute.MemoryRaw, postJson({ content }), agentId),
  readBootstrapFile: (filename, options = {}) => apiJson(personaPath(filename), {}, options.agentId),
  writeBootstrapFile: (filename, content, options = {}) =>
    apiJson(personaPath(filename), postJson({ content }), options.agentId),
};

export async function memoryEnabled(): Promise<boolean> {
  return (await apiJson<{ enabled: boolean }>(AgentRoute.MemoryEnabled)).enabled;
}

export async function setMemoryEnabled(enabled: boolean): Promise<boolean> {
  const result = await apiJson<{ success: boolean }>(AgentRoute.MemoryEnabled,
    { ...postJson({ enabled }), method: 'PATCH' });
  return result.success;
}
