import { COWORK_TEMP_SESSION_ID_PREFIX } from '@shared/cowork/constants';

import { AgentRoute, SubagentAction } from '../../web/agent/constants';
import { apiJson, postJson } from './api';

type Cowork = Window['electron']['cowork'];
type Methods = Pick<Cowork, 'listSubagentSessions' | 'listSubagentSessionsByAgent' | 'getSubTaskHistory' | 'deleteSubagentSession'>;

export function subagents(owner: (id: string) => string): Methods {
  function call<T>(action: string, params: object, agentId: string) {
    return apiJson<T>(AgentRoute.Subagents, postJson({ ...params, action }), agentId);
  }
  return {
    listSubagentSessions: async parentSessionId => parentSessionId.startsWith(COWORK_TEMP_SESSION_ID_PREFIX)
      ? { success: true, runs: [] }
      : call(SubagentAction.List, { parentSessionId }, owner(parentSessionId)),
    getSubTaskHistory: data => call(SubagentAction.History, data, owner(data.parentSessionId)),
    deleteSubagentSession: data => call(SubagentAction.Delete, data, owner(data.parentSessionId)),
    async listSubagentSessionsByAgent({ agentId, limit = 20, offset = 0 }) {
      return call(SubagentAction.ByAgent, { agentId, limit, offset }, agentId);
    },
  };
}
