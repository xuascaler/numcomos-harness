import { type CoworkBtwEntry, CoworkBtwStatus } from '@shared/cowork/btw';
import { COWORK_TEMP_SESSION_ID_PREFIX, CoworkIpcChannel as Action } from '@shared/cowork/constants';
import type { ContextMaintenanceEvent } from '@shared/cowork/contextMaintenance';
import type { CoworkGoal } from '@shared/cowork/goal';

import { type AgentMessage, AgentRoute, type AgentSession } from '../../web/agent/constants';
import type { CoworkContextUsage, CoworkSessionResult } from '../types/cowork';
import { sideBridge } from './advancedSide';
import { apiFetch, apiJson, postJson } from './api';
import { downloadBlob, errorMessage } from './files';

type Cowork = Window['electron']['cowork'];
type Methods = Pick<Cowork, 'sideChat' | 'getContextUsage' | 'compactContext' | 'forkSession' | 'runGoalCommand'
  | 'getMessageEdit' | 'checkMessageEdit' | 'editMessage' | 'recoverMessageEdit' | 'switchMessageVersion'
  | 'exportSessionDiagnostics' | 'submitBtw' | 'abortBtw' | 'onStreamBtwResult' | 'onStreamGoal'
  | 'onStreamContextMaintenance' | 'onStreamContextUsage'>;

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe(callback: (value: T) => void) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    send(value: T) { listeners.forEach(callback => callback(value)); },
  };
}
const btw = event<{ sessionId: string; result: CoworkBtwEntry }>();
const maintenance = event<ContextMaintenanceEvent>();
const goals = event<{ sessionId: string; goal: CoworkGoal | null }>();
const usage = event<{ sessionId: string; usage: CoworkContextUsage }>();

export function relayAdvanced(sessionId: string, data: {
  goal?: CoworkGoal | null; usage?: CoworkContextUsage; maintenance?: ContextMaintenanceEvent;
}) {
  if (data.goal !== undefined) goals.send({ sessionId, goal: data.goal });
  if (data.usage) usage.send({ sessionId, usage: data.usage });
  if (data.maintenance) maintenance.send(data.maintenance);
}

export function advancedBridge(
  owner: (id: string) => string, origins: Map<string, string>, getSession: (id: string) => Promise<CoworkSessionResult>,
  observeGoal: (row: AgentSession, agent: string, previousMessageId?: string) => void,
  publish: (id: string, message: AgentMessage) => void,
): Methods {
  const call = async <T>(action: string, options: { sessionId: string }, agent = owner(options.sessionId)) => {
    try {
      return await apiJson<T>(AgentRoute.Advanced, postJson({ ...options, action }), agent);
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  };
  return {
    sideChat: sideBridge(owner, origins),
    getMessageEdit: sessionId => sessionId.startsWith(COWORK_TEMP_SESSION_ID_PREFIX)
      ? Promise.resolve({ success: true })
      : call<import('@shared/cowork/messageEdit').CoworkMessageEditResult>(Action.GetMessageEdit, { sessionId }),
    checkMessageEdit: options => call(Action.CheckMessageEdit, options),
    editMessage: options => call(Action.EditMessage, options),
    recoverMessageEdit: options => call(Action.RecoverMessageEdit, options),
    switchMessageVersion: options => call(Action.SwitchMessageVersion, options),
    getContextUsage: sessionId => call(Action.GetSessionContextUsage, { sessionId }),
    async compactContext(sessionId, startedAt = Date.now()) {
      const manualRequest = { startedAt, requestId: crypto.randomUUID() };
      maintenance.send({ sessionId, active: true, manualRequest });
      try {
        const options = { sessionId, startedAt };
        const result = await call<Awaited<ReturnType<Cowork['compactContext']>> & { message?: AgentMessage }>(Action.CompactSessionContext, options);
        if ('message' in result && result.message) publish(sessionId, result.message);
        return result;
      } finally {
        maintenance.send({ sessionId, active: false, manualRequest });
      }
    },
    async runGoalCommand(options) {
      const agent = owner(options.sessionId);
      const result = await call<Awaited<ReturnType<Cowork['runGoalCommand']>> & { previousMessageId?: string }>(Action.GoalCommand, options, agent);
      if ('isRunning' in result && result.isRunning) {
        void apiJson<AgentSession>(AgentRoute.Session(options.sessionId), {}, agent)
          .then(row => observeGoal(row, agent, result.previousMessageId)).catch(() => {});
      }
      return result;
    },
    async forkSession(options) {
      const agent = owner(options.sessionId);
      const result = await call<{ success: true; forkId: string }>(Action.ForkSession, options, agent);
      if (!('forkId' in result)) return result;
      origins.set(result.forkId, agent);
      return getSession(result.forkId);
    },
    async exportSessionDiagnostics({ sessionId }) {
      try {
        const response = await apiFetch(AgentRoute.Advanced, postJson({ sessionId, action: Action.ExportSessionDiagnostics }), owner(sessionId));
        if (!response.ok) throw new Error((await response.json()).error);
        const name = decodeURIComponent(response.headers.get('x-archive-name') || 'diagnostics.zip');
        downloadBlob(await response.blob(), name);
        return { success: true, path: name };
      } catch (error) {
        return { success: false, error: errorMessage(error) };
      }
    },
    async submitBtw(options) {
      const { runId, sessionId } = options;
      const createdAt = Date.now();
      void call<{ result: CoworkBtwEntry }>(Action.SubmitBtw, options).then(response => {
        const result = 'result' in response ? response.result : {
          ...options, createdAt, completedAt: Date.now(), status: CoworkBtwStatus.Failed, error: response.error,
        };
        btw.send({ sessionId, result });
      });
      return { success: true, runId };
    },
    async abortBtw(options) {
      const result = await call<Awaited<ReturnType<Cowork['abortBtw']>>>(Action.AbortBtw, options);
      return 'aborted' in result ? result : { ...result, runId: options.runId, aborted: false };
    },
    onStreamBtwResult: btw.subscribe, onStreamGoal: goals.subscribe,
    onStreamContextMaintenance: maintenance.subscribe, onStreamContextUsage: usage.subscribe,
  };
}
