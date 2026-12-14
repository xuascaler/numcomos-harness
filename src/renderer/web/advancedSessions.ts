import { ASK_USER_QUESTION_TOOL_NAME, COWORK_SESSION_PAGE_SIZE, CoworkIpcChannel as Action } from '@shared/cowork/constants';
import type { CoworkSessionContentMatch } from '@shared/cowork/search';
import { COWORK_SESSION_FILTER_MAX_LIMIT } from '@shared/cowork/sessionFilter';

import { type AgentApproval, AgentRoute } from '../../web/agent/constants';
import type { CoworkPermissionRequest, CoworkSessionSummary } from '../types/cowork';
import { listAgents } from './agents';
import { apiJson, postJson } from './api';
import { errorMessage } from './files';

type Cowork = Window['electron']['cowork'];
type Methods = Pick<Cowork, 'listPendingPermissions' | 'getPendingQuestions' | 'reorderPinnedSessions'
  | 'setSessionPinned' | 'searchSessionContent'>;
type Permission = { sessionId: string; request: CoworkPermissionRequest };
type PermissionBatch = { items: Array<{ sessionId: string; approval?: AgentApproval }> };

export function advancedSessions(
  owner: (id: string) => string,
  origins: Map<string, string>,
  list: (options: { agentId?: string; limit: number }) => Promise<{ sessions: CoworkSessionSummary[] }>,
  pending: (id: string, approval: AgentApproval) => Permission,
  watch: (id: string) => void,
): Methods {
  let activeRead: Promise<Permission[]> | undefined;
  function restorePermissions() {
    if (activeRead) return activeRead;
    activeRead = (async () => {
      const enabled = (await listAgents()).filter(item => item.enabled);
      const batches = await Promise.all(enabled.map(async agent => {
        const data = await apiJson<PermissionBatch>(AgentRoute.Advanced, postJson({ action: Action.PermissionList }), agent.id);
        return data.items.flatMap(({ sessionId, approval }) => {
          origins.set(sessionId, agent.id);
          watch(sessionId);
          return approval ? [pending(sessionId, approval)] : [];
        });
      }));
      return batches.flat();
    })().finally(() => { activeRead = undefined; });
    return activeRead;
  }
  return {
    async listPendingPermissions() {
      return { success: true, items: await restorePermissions() };
    },
    async getPendingQuestions() {
      return (await restorePermissions()).map(item => item.request).filter(request => request.toolName === ASK_USER_QUESTION_TOOL_NAME);
    },
    async setSessionPinned({ sessionId, pinned }) {
      try {
        const result = await apiJson<{ pinOrder: number | null }>(
          AgentRoute.Session(sessionId), { ...postJson({ pinned }), method: 'PATCH' }, owner(sessionId),
        );
        return { success: true, pinOrder: result.pinOrder };
      } catch (error) {
        return { success: false, error: errorMessage(error) };
      }
    },
    async reorderPinnedSessions({ sessionIds }) {
      try {
        const read = async () => (await list({ limit: Number.MAX_SAFE_INTEGER })).sessions
          .filter(row => row.pinned).slice(0, COWORK_SESSION_FILTER_MAX_LIMIT);
        const current = await read();
        const pinned = new Set(current.map(item => item.id));
        const selected = sessionIds.map(id => id.trim()).filter(id => pinned.has(id));
        if (!selected.length) return { success: true, sessions: current };
        const ids = [...new Set([...selected, ...pinned])];
        const base = Math.max(Date.now(), Math.max(...current.map(row => row.pinOrder ?? 0)) + ids.length);
        const groups = new Map<string, Array<{ id: string; pinOrder: number }>>();
        ids.forEach((id, index) => {
          const agent = owner(id);
          const items = groups.get(agent) ?? [];
          items.push({ id, pinOrder: base - index });
          groups.set(agent, items);
        });
        await Promise.all([...groups].map(([agent, orders]) =>
          apiJson(AgentRoute.Advanced, postJson({ action: Action.ReorderPinnedSessions, orders }), agent)));
        return { success: true, sessions: await read() };
      } catch (error) {
        return { success: false, error: errorMessage(error) };
      }
    },
    async searchSessionContent({ query, agentId, limit = COWORK_SESSION_PAGE_SIZE }) {
      if (!query.trim()) return { success: true, results: [] };
      const { sessions } = await list({ agentId, limit: Number.MAX_SAFE_INTEGER });
      const agents = [...new Set(sessions.map(session => owner(session.id)))];
      const hits = await Promise.all(agents.map(async agent => {
        const result = await apiJson<{ matches: CoworkSessionContentMatch[] }>(
          AgentRoute.Advanced, postJson({ action: Action.SearchSessionContent, query, limit }), agent,
        );
        return result.matches;
      }));
      const matches = new Map(hits.flat().map(hit => [hit.sessionId, hit]));
      const results = sessions.flatMap(session => {
        const match = matches.get(session.id);
        return match ? [{ session, match }] : [];
      }).sort((a, b) => b.session.updatedAt - a.session.updatedAt).slice(0, limit);
      return { success: true, results };
    },
  };
}
