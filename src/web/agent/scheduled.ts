import type { LobsterSchedulerBridgePort } from '../../main/libs/dsh/dshHostBridgeWiring';
import { executeDshScheduledTask } from '../../main/libs/dsh/dshScheduledTurn';
import type { LobsterSchedulerExecutor, LobsterSchedulerRunResult } from '../../main/scheduledTask/lobsterScheduler';
import { DeliveryMode, PayloadKind } from '../../scheduledTask/constants';
import { CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { announceDelivery } from '../tasks/options';
import { isConfigured, type ModelConfig } from './config';
import { AgentError } from './constants';
import type { Harness } from './harness';
import type { SessionStore } from './store';
import { Turn } from './turn';

// The bridge is registered before the scheduler opens. Resolve it lazily so
// chat-created schedules and the task form share a single SQLite scheduler.
export function scheduleTools(store: SessionStore, live: (id: string) => boolean): LobsterSchedulerBridgePort | undefined {
  const { agentId, getScheduler, resolveCwd } = store.options;
  if (!getScheduler) return;
  return {
    withSessionAccess(id, operation) {
      if (!id || !live(id)) throw new Error(AgentError.Expired);
      const scheduler = getScheduler();
      return scheduler.withSessionAccess ? scheduler.withSessionAccess(id, operation) : operation();
    },
    listTasks: () => getScheduler().listTasks(),
    getTask: id => getScheduler().getTask(id),
    createTask(input) {
      if (input.agentId !== agentId || input.payload.kind !== PayloadKind.AgentTurn
        || (input.delivery && input.delivery.mode !== DeliveryMode.None && !announceDelivery(input.delivery))) throw new Error(AgentError.InvalidInput);
      if (input.payload.workingDirectory) resolveCwd?.(input.payload.workingDirectory);
      return getScheduler().createTask(input);
    },
    updateTask(id, patch) {
      if ((patch.agentId && patch.agentId !== agentId) || (patch.delivery && patch.delivery.mode !== DeliveryMode.None && !announceDelivery(patch.delivery))) {
        throw new Error(AgentError.InvalidInput);
      }
      if (patch.payload?.kind === PayloadKind.AgentTurn && patch.payload.workingDirectory) resolveCwd?.(patch.payload.workingDirectory);
      return getScheduler().updateTask(id, patch);
    },
    toggleTask: (id, enabled) => getScheduler().toggleTask(id, enabled),
    deleteTask: id => getScheduler().deleteTask(id),
  };
}

export function scheduledExecutor(
  store: SessionStore,
  harness: Harness,
  settings: { config: ModelConfig; running: number },
  running: Map<string, Turn>,
  removing: Set<string>,
): LobsterSchedulerExecutor {
  return async (task, signal, runId) => {
    const { config } = settings;
    if (!isConfigured(config)) return { error: AgentError.NotConfigured };
    if (task.agentId && task.agentId !== store.options.agentId) return { error: AgentError.InvalidInput };
    const { adapter } = harness;
    let cwd = store.root;
    const { onlineEditors, agentId, resolveCwd } = store.options;
    const turn = new Turn('', () => {}, true, onlineEditors?.forRun(agentId, () => cwd, resolveCwd));
    let sessionId: string | undefined;
    let model: string | undefined;
    let submitted: Promise<void> | undefined;
    let result: LobsterSchedulerRunResult | undefined;
    settings.running++;
    try {
      result = await executeDshScheduledTask({
        hostManager: harness.host,
        ...(task.delivery.mode === DeliveryMode.Announce ? store.options.imDelivery?.() : undefined),
        getDefaultCwd: () => store.options.resolveCwd?.('') ?? store.root,
        coworkStore: {
          prepareScheduledTaskSession(options) {
            cwd = options.cwd;
            sessionId = store.prepareScheduledTaskSession(options, id => running.has(id) || removing.has(id));
            model = options.modelOverride;
            running.set(sessionId, turn);
            return sessionId;
          },
          getScheduledRunSummary: (id, requestId) => store.getScheduledRunSummary(id, requestId),
        },
        runtimeAdapter: {
          on: adapter.on.bind(adapter),
          off: adapter.off.bind(adapter),
          startSession: async (id, prompt, options) => {
            // Only the native scheduler can supply autoApprove and its run ID.
            if (id !== sessionId || !options?.autoApprove || options.requestId !== runId) throw new Error(AgentError.InvalidInput);
            submitted = harness.run(config, prompt, turn, id, false, model, [], options);
            await submitted;
          },
          stopSession: id => {
            if (id === sessionId) turn.controller.abort();
          },
        },
      }, task, AbortSignal.any([signal, turn.signal]), runId);
      return result;
    } finally {
      // The native completion event can precede adapter cleanup. Keep the
      // conversation reserved until the previous turn no longer owns it.
      await submitted?.catch(() => {});
      settings.running--;
      if (sessionId && running.get(sessionId) === turn) {
        running.delete(sessionId);
        const status = result?.error || !result ? Status.Error : result.stopped ? Status.Idle : Status.Completed;
        store.updateSession(sessionId, { status });
      }
    }
  };
}
