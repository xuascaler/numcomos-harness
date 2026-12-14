import { t } from '../../main/i18n';
import { prepareMessageEdit } from '../../main/libs/agentEngine/prepareMessageEdit';
import type { CoworkStartOptions } from '../../main/libs/agentEngine/types';
import type { CoworkBtwEntry } from '../../shared/cowork/btw';
import { CoworkContextUsageSource, CoworkIpcChannel as Action, CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { messageEditTranslations } from '../../shared/cowork/messageEdit';
import { COWORK_SESSION_FILTER_MAX_LIMIT } from '../../shared/cowork/sessionFilter';
import { CoworkSideChatIpcChannel } from '../../shared/cowork/sideChat';
import { diagnostics, forkHistory } from './advancedHistory';
import { createSideApi } from './advancedSide';
import { searchHistory } from './advancedStore';
import { isConfigured, type ModelConfig } from './config';
import { AgentError, AgentEvent } from './constants';
import type { Harness } from './harness';
import { sessionMessage } from './messages';
import type { SessionStore } from './store';
import { Turn } from './turn';

export interface AdvancedDeps {
  store: SessionStore;
  harness: Harness;
  running: Map<string, Turn>;
  removing: Set<string>;
  settling: Map<Turn, Promise<void>>;
  pending: Set<Promise<unknown>>;
  settings: { config: ModelConfig; running: number };
  isClosed: () => boolean;
}

const ok = (extra: object = {}) => Response.json({ success: true, ...extra });
const fail = (error: AgentError, status = 400) => Response.json({ error }, { status });
const allowedErrors = new Set<string>([...Object.values(messageEditTranslations.en), ...Object.values(messageEditTranslations.zh)]);

export function createAdvancedApi(deps: AdvancedDeps) {
  const { store, harness, running, removing, settling, pending, settings, isClosed } = deps;
  const { adapter } = harness;
  const side = createSideApi(deps);
  const sideRuns = new Map<string, { id: string; done: PromiseWithResolvers<Response> }>();
  const onResult = (id: string, entry: CoworkBtwEntry) => {
    const run = sideRuns.get(entry.runId);
    if (!run || run.id !== id) return;
    run.done.resolve(ok({ result: entry.error ? { ...entry, error: undefined } : entry }));
    sideRuns.delete(entry.runId);
  };
  adapter.on('btwResult', onResult);
  adapter.on('goalUpdate', (id, goal) => running.get(id)?.sendChatEvent({ type: AgentEvent.Advanced, goal }));
  adapter.on('contextUsageUpdate', (id, usage) => running.get(id)?.sendChatEvent({ type: AgentEvent.Advanced, usage }));
  adapter.on('contextMaintenance', (id, active, manualRequest) => running.get(id)?.sendChatEvent({
    type: AgentEvent.Advanced, maintenance: { sessionId: id, active, manualRequest },
  }));

  function editState(id: string) {
    const op = store.messageEdits.pending(id);
    if (!op) return undefined;
    const { operationId, messageId, prompt, phase, removedImageIndexes } = op;
    return { operationId, messageId, prompt, phase, removedImageIndexes };
  }

  function track<T>(task: Promise<T>) {
    pending.add(task);
    const release = () => pending.delete(task);
    void task.then(release, release);
    return task;
  }

  /** Native edits and goal creation acknowledge before inference finishes.
   * Keep the exact same host tools, stop route and approval lifetime as chat. */
  function startTurn(id: string, submit: (options: CoworkStartOptions, check: () => void) => Promise<Response>) {
    const turn = new Turn('', () => {});
    const admitted = Promise.withResolvers<Response>();
    const check = () => {
      turn.signal.throwIfAborted();
      if (isClosed() || !store.row(id)) throw new Error(AgentError.Expired);
    };
    running.set(id, turn);
    settings.running++;
    const work = harness.run(settings.config, '', turn, id, true, store.row(id)?.modelOverride || '', [], {}, undefined,
      async options => {
        check();
        const response = await submit(options, check);
        if (!turn.signal.aborted) admitted.resolve(response);
      }).catch(error => {
        admitted.reject(error);
      }).finally(() => {
        admitted.reject(new Error(AgentError.Cancelled));
        if (running.get(id) === turn) running.delete(id);
        settling.delete(turn);
        settings.running--;
      });
    settling.set(turn, work);
    track(work);
    return admitted.promise;
  }

  async function execute(data: Record<string, unknown>) {
    const { action, sessionId: id, messageId, operationId, targetIndex, prompt, removedImageIndexes, runId, question, command } = data;
    if (typeof action === 'string' && Object.values<string>(CoworkSideChatIpcChannel).includes(action)) return side.handle(data);
    if (isClosed()) return fail(AgentError.Busy, 503);
    if (action === Action.PermissionList) {
      const items = [...running].flatMap(([sessionId, turn]) => {
        if (turn.unattended || turn.signal.aborted || !store.row(sessionId)) return [];
        return [{ sessionId, approval: turn.approval }];
      });
      return ok({ items });
    }
    if (action === Action.SearchSessionContent && typeof data.query === 'string') {
      const limit = typeof data.limit === 'number' && Number.isSafeInteger(data.limit) ? Math.max(1, data.limit) : 50;
      return ok({ matches: searchHistory(store.db, store.options.agentId, data.query, Math.min(COWORK_SESSION_FILTER_MAX_LIMIT, limit)) });
    }
    if (action === Action.ReorderPinnedSessions) {
      const { orders } = data;
      if (!Array.isArray(orders) || orders.length > COWORK_SESSION_FILTER_MAX_LIMIT || orders.some(entry =>
        typeof entry?.id !== 'string' || !store.row(entry.id)?.pinned || !Number.isSafeInteger(entry.pinOrder)
        || entry.pinOrder < 1 || entry.pinOrder > Date.now() + 86400000)) return fail(AgentError.InvalidInput);
      store.runSessionTransaction(() => {
        const update = store.db.prepare('UPDATE sessions SET pinOrder=? WHERE id=? AND agentId=? AND pinned=1');
        for (const item of orders) update.run(item.pinOrder, item.id, store.options.agentId);
      });
      return ok();
    }
    if (typeof id !== 'string' || !id) return fail(AgentError.InvalidInput);
    const row = store.row(id);
    if (!row) return fail(AgentError.NotFound, 404);
    const check = () => {
      if (isClosed() || !store.row(id)) throw new Error(AgentError.Expired);
    };
    const active = running.get(id);
    const busy = active || row.status === Status.Running || adapter.isSessionActive(id);
    const errorResult = (error: unknown) => {
      const message = error instanceof Error ? error.message : '';
      if (allowedErrors.has(message) || action === Action.EditMessage || action === Action.RecoverMessageEdit) {
        return Response.json({ success: false, error: allowedErrors.has(message) ? message : t('coworkEditFailed'), pending: editState(id) });
      }
      return fail(Object.values<string>(AgentError).includes(message) ? message as AgentError : AgentError.Provider, 409);
    };
    try {
      if (action === Action.ExportSessionDiagnostics) return diagnostics(store, id);
      if (action === Action.GetSessionContextUsage) {
        if (row.nativeId && !harness.host.isReady()) await harness.start();
        check();
        const usage = await adapter.getContextUsage(id);
        return ok({ usage, source: usage ? CoworkContextUsageSource.Live : CoworkContextUsageSource.Unavailable });
      }
      if (action === Action.GetMessageEdit) return ok({ pending: editState(id) });
      if (action === Action.AbortBtw) {
        if (typeof runId !== 'string' || sideRuns.get(runId)?.id !== id) return ok({ runId, aborted: false });
        return Response.json(await adapter.abortBtw(id, runId));
      }
      if (removing.has(id)) return fail(AgentError.Busy, 409);
      if (action === Action.SubmitBtw) {
        if (typeof runId !== 'string' || !runId || runId.length > 256 || typeof question !== 'string' || !question.trim()
          || !row.nativeId || sideRuns.has(runId)) return fail(AgentError.InvalidInput);
        if (!isConfigured(settings.config)) return fail(AgentError.NotConfigured, 409);
        const done = Promise.withResolvers<Response>();
        sideRuns.set(runId, { id, done });
        settings.running++;
        try {
          const submit = async () => {
            check();
            await adapter.submitBtw(id, question, runId);
          };
          if (active) await submit();
          else await harness.run(settings.config, '', new Turn('', () => {}), id, true, row.modelOverride || '', [], {}, undefined, submit);
          if (isClosed()) await adapter.abortBtw(id, runId);
          return await done.promise;
        } finally {
          sideRuns.delete(runId);
          settings.running--;
        }
      }
      if (row.imPlatform && action !== Action.ForkSession) return fail(AgentError.InvalidInput);
      if (action === Action.GoalCommand) {
        if (typeof command !== 'string' || !command.trim() || command.length > 64000) return fail(AgentError.InvalidInput);
        if (!isConfigured(settings.config)) return fail(AgentError.NotConfigured, 409);
        if (adapter.hasPendingMessageEdit(id) || active?.unattended) return fail(AgentError.Busy, 409);
        const submit = async (assert: () => void) => {
          const previousMessageId = store.messages(id, 1)[0]?.id;
          const goal = await adapter.runGoalCommand(id, command.trim(), assert);
          assert();
          return ok({ goal, previousMessageId, isRunning: adapter.isSessionActive(id) });
        };
        if (active) return await submit(check);
        return await startTurn(id, (_options, assert) => submit(assert));
      }
      if (busy) return fail(AgentError.Busy, 409);
      if (action === Action.RecoverMessageEdit && typeof operationId === 'string') {
        await adapter.recoverMessageEdit(id, operationId);
        return ok();
      }
      if (adapter.hasPendingMessageEdit(id)) throw new Error(t('coworkEditRecoveryNeeded'));
      if (action === Action.ForkSession || action === Action.CompactSessionContext) {
        removing.add(id);
        settings.running++;
        try {
          if (action === Action.CompactSessionContext) {
            if (!isConfigured(settings.config)) return fail(AgentError.NotConfigured, 409);
            const startedAt = typeof data.startedAt === 'number' && Number.isFinite(data.startedAt) ? data.startedAt : Date.now();
            let response: Response | undefined;
            await harness.run(settings.config, '', new Turn('', () => {}), id, true, row.modelOverride || '', [], {}, undefined, async () => {
              check();
              const result = await adapter.compactContext(id, startedAt);
              const latest = result.compacted ? store.messages(id, 1)[0] : undefined;
              response = ok({ ...result, message: latest && sessionMessage(latest) });
            });
            return response ?? fail(AgentError.Provider);
          }
          const { forkedFromMessageId: boundary, title } = data;
          if ((boundary != null && typeof boundary !== 'string') || (title != null && (typeof title !== 'string' || title.length > 256))) {
            return fail(AgentError.InvalidInput);
          }
          const forkId = await forkHistory(store, adapter, id, typeof boundary === 'string' ? boundary.trim() || null : null, typeof title === 'string' ? title.trim() : '', check);
          return ok({ forkId });
        } finally {
          removing.delete(id);
          settings.running--;
        }
      }
      if (typeof messageId !== 'string' || !messageId.trim()) return fail(AgentError.InvalidInput);
      if (action === Action.SwitchMessageVersion && typeof targetIndex === 'number' && Number.isInteger(targetIndex) && targetIndex >= 1) {
        return ok({ messageId: await adapter.switchMessageVersion({ sessionId: id, messageId, targetIndex }) });
      }
      if (action === Action.CheckMessageEdit || action === Action.EditMessage) {
        const message = store.getMessage(id, messageId);
        const readDurableImage = (sessionId: string, ref: object) => adapter.readDurableSessionAttachment(sessionId, { ...ref });
        if (action === Action.CheckMessageEdit) {
          await prepareMessageEdit(message, { sessionId: id, messageId, prompt: message?.content ?? '' }, { readDurableImage, validateOnly: true });
          return ok();
        }
        if (typeof prompt !== 'string' || prompt.length > 64000 || (removedImageIndexes !== undefined
          && (!Array.isArray(removedImageIndexes) || !removedImageIndexes.every(Number.isSafeInteger)))) return fail(AgentError.InvalidInput);
        if (!isConfigured(settings.config)) return fail(AgentError.NotConfigured, 409);
        const request = { sessionId: id, messageId, prompt, removedImageIndexes: Array.isArray(removedImageIndexes) ? removedImageIndexes : undefined };
        return await startTurn(id, async (options, assert) => {
          const prepared = await prepareMessageEdit(message, request, { readDurableImage });
          assert();
          await adapter.editMessage(request, { ...options, ...prepared, checkAccount: assert });
          return ok({ pending: editState(id) });
        });
      }
      return fail(AgentError.InvalidInput);
    } catch (error) {
      return errorResult(error);
    }
  }

  return {
    handle: (data: Record<string, unknown>) => track(execute(data)),
    remove: side.remove,
    async close() {
      await side.close();
      adapter.off('btwResult', onResult);
      for (const [runId, run] of sideRuns) {
        run.done.resolve(fail(AgentError.Cancelled, 409));
        await adapter.abortBtw(run.id, runId);
      }
    },
  };
}
