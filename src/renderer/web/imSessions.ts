import type { DshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import type { AgentSessionSummary } from '../../web/agent/constants';
import { IM_ROUTE, ImMethod } from '../../web/im/constants';
import { DSH_PERMISSION_PRESET_CHANGED_EVENT } from '../services/dshHost';
import { apiJson, getCurrentSession, postJson } from './api';
import { isWatching } from './chatRecovery';

type Cowork = Window['electron']['cowork'];
type Listener = Parameters<Cowork['onSessionsChanged']>[0];
type ModelListener = Parameters<NonNullable<Cowork['onSessionModelOverrideChanged']>>[0];
type Change = Pick<AgentSessionSummary, 'id' | 'updatedAt' | 'running' | 'modelOverride'> & {
  agentId: string;
  permissionPreset?: DshPermissionPreset | null;
};
type ChangeIndex = { success: boolean; imSessions?: Change[]; dshSessions?: Change[] };
const POLL_MS = 2_000;

// A conversation can be visible in both IM and DSH. Notify Cowork once,
// using the latest revision, so a stale entry cannot reset the active model.
function mergeChanges(index: ChangeIndex) {
  const changes = new Map<string, Change>();
  for (const row of [...(index.imSessions ?? []), ...(index.dshSessions ?? [])]) {
    const current = changes.get(row.id);
    if (!current || (row.agentId === current.agentId && row.updatedAt > current.updatedAt)) {
      changes.set(row.id, row);
    }
  }
  return changes.values();
}

// Only the conversation opened by the user needs a transcript. The sidebar
// and session filters share one subscription to the server's compact index.
export function imSessionEvents(origins: Map<string, string>) {
  const listeners = new Set<Listener>();
  const modelListeners = new Set<ModelListener>();
  let previous = new Map<string, Change>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: AbortController | undefined;

  async function refresh() {
    if (active || document.hidden || !listeners.size) return;
    const request = new AbortController();
    active = request;
    try {
      const response = await apiJson<ChangeIndex>(IM_ROUTE, {
        ...postJson({ method: ImMethod.ListImSessions, args: [] }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
      });
      if (request.signal.aborted || !response.success || !(response.imSessions || response.dshSessions)) return;
      const next = new Map<string, Change>();
      const sessionIds: string[] = [];
      for (const row of mergeChanges(response)) {
        const { id, agentId, running, modelOverride } = row;
        if (!id || !agentId || (origins.has(id) && origins.get(id) !== agentId)) continue;
        const old = previous.get(id);
        origins.set(id, agentId);
        if (row.permissionPreset && row.permissionPreset !== old?.permissionPreset && getCurrentSession()?.id === id) {
          window.dispatchEvent(new CustomEvent(DSH_PERMISSION_PRESET_CHANGED_EVENT, {
            detail: { sessionId: id, preset: row.permissionPreset },
          }));
        }
        // A running conversation follows its own message/approval stream.
        // Defer its final refresh until that stream has released ownership.
        if (isWatching(id)) {
          next.set(id, old ? { ...old, permissionPreset: row.permissionPreset } : { ...row, running: true });
          continue;
        }
        next.set(id, row);
        const switched = old && (old.modelOverride ?? '') !== (modelOverride ?? '');
        if (switched) {
          for (const notify of modelListeners) notify({ sessionId: id, modelOverride: modelOverride ?? '' });
        }
        if (!old || switched || old.running !== running || (!running && old.updatedAt !== row.updatedAt)) {
          sessionIds.push(id);
        }
      }
      previous = next;
      // A missing ID may simply have aged out of this bounded index. An
      // unscoped or empty change would also reload an unrelated active chat.
      if (sessionIds.length) for (const notify of listeners) notify({ sessionIds });
    } catch {
      // Keep the last successful index through a temporary disconnection.
    } finally {
      if (active === request) active = undefined;
    }
  }

  return {
    onSessionsChanged(listener: Listener) {
      listeners.add(listener);
      if (!timer) {
        timer = setInterval(refresh, POLL_MS);
        document.addEventListener('visibilitychange', refresh);
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        clearInterval(timer);
        timer = undefined;
        document.removeEventListener('visibilitychange', refresh);
        active?.abort();
        active = undefined;
        previous.clear();
      };
    },
    onSessionModelOverrideChanged(listener: ModelListener) {
      modelListeners.add(listener);
      return () => modelListeners.delete(listener);
    },
  };
}
