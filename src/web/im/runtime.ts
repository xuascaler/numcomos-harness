import { EventEmitter } from 'node:events';

import { t } from '../../main/i18n';
import type { DshImInboundHandlerDeps } from '../../main/im/dshImInboundHandler';
import type { CoworkStartOptions, PermissionRequest, PermissionResult } from '../../main/libs/agentEngine/types';
import { CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { permissionResult, toApproval } from '../agent/approval';
import { isConfigured, type ModelConfig } from '../agent/config';
import { AgentEvent } from '../agent/constants';
import type { Harness } from '../agent/harness';
import type { SessionStore } from '../agent/store';
import { Turn } from '../agent/turn';

export interface ImRuntimeOptions {
  store: SessionStore;
  harness: Harness;
  running: Map<string, Turn>;
  removing: Set<string>;
  settling: Map<Turn, Promise<void>>;
  settings: { config: ModelConfig; running: number };
  isClosed: () => boolean;
}

const Event = {
  Error: 'error', Done: 'complete', Stop: 'sessionStopped', Approval: 'permissionRequest', Resolved: 'permissionResolved',
} as const;

/** Expose desktop runtime events to the native IM queue, but only release
 * a turn once web bookkeeping and provider synchronization have settled. */
export function imRuntime(options: ImRuntimeOptions, changed: (id: string) => void) {
  const { harness, store, running, settings, settling, removing, isClosed } = options;
  const { adapter } = harness;
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const active = new Map<string, Turn>();
  const reason = new Map<string, string>();
  const approvals = new Map<string, { turn: Turn; id: string; native: boolean }>();
  const onError = (id: string, message: string) => { if (active.has(id)) reason.set(id, message); };
  adapter.on(Event.Error, onError);

  async function run(id: string, prompt: string, opts: CoworkStartOptions = {}, resume = false) {
    const row = store.row(id);
    if (!row?.imPlatform || isClosed() || removing.has(id) || running.has(id)) throw new Error(t('coworkSessionAdmissionFailed'));
    const cwd = store.options.resolveCwd?.('') ?? store.root;
    const turn = new Turn('', event => {
      // Local MCP calls have no native DSH approval event. Give them the same
      // sender verification and timeout as other IM tools.
      if (event.type === AgentEvent.Approval && turn.approval) {
        const approval = turn.approval;
        approvals.set(approval.id, { turn, id, native: false });
        events.emit(Event.Approval, id, {
          requestId: approval.id, toolName: approval.tool, toolInput: JSON.parse(approval.detail),
        });
      }
      changed(id);
    }, false, store.options.onlineEditors?.forRun(store.options.agentId, () => cwd, store.options.resolveCwd));
    store.db.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(cwd, id);
    store.updateSession(id, { status: Status.Running });
    running.set(id, turn);
    active.set(id, turn);
    settings.running++;
    changed(id);
    let failure: string | undefined;
    const work = (async () => {
      try {
        if (!isConfigured(settings.config)) throw new Error(t('coworkSessionAdmissionFailed'));
        await harness.run(settings.config, prompt, turn, id, resume, row.modelOverride || '', [], opts);
      } catch {
        failure = reason.get(id) || t('coworkSessionAdmissionFailed');
      } finally {
        reason.delete(id);
        active.delete(id);
        running.delete(id);
        settings.running--;
        for (const [key, owner] of approvals) if (owner.turn === turn) approvals.delete(key);
        const stopped = turn.signal.aborted;
        store.updateSession(id, { status: stopped ? Status.Idle : failure ? Status.Error : Status.Completed });
        changed(id);
        if (stopped) events.emit(Event.Stop, id);
        else if (failure) events.emit(Event.Error, id, failure);
        else events.emit(Event.Done, id, store.row(id)?.nativeId);
      }
    })();
    settling.set(turn, work);
    try { await work; }
    finally { settling.delete(turn); }
  }

  async function stop(id: string, checkAccess?: () => void) {
    checkAccess?.();
    const turn = active.get(id);
    if (!turn) return false;
    turn.controller.abort();
    await settling.get(turn);
    return !active.has(id);
  }

  // Both the browser and the IM relay can decide. Claim this request before
  // awaiting DSH so a late reply can never authorize a newer tool call.
  async function decide(key: string, result: PermissionResult) {
    const pending = approvals.get(key);
    if (!pending || active.get(pending.id) !== pending.turn || pending.turn.signal.aborted) return false;
    const { turn, id, native } = pending;
    approvals.delete(key);
    if (native) {
      if (turn.approval?.id === key) turn.approval = undefined;
      try { await adapter.respondToPermission(key, result); }
      catch (error) {
        turn.controller.abort();
        throw error;
      }
    } else {
      if (!turn.decide(key, result.behavior === 'allow')) return false;
      events.emit(Event.Resolved, id, key);
    }
    return true;
  }

  const runtime: DshImInboundHandlerDeps['runtime'] = {
    on(event, listener) { events.on(event, listener); return this; },
    off(event, listener) { events.off(event, listener); return this; },
    startSession: (id, prompt, opts) => run(id, prompt, opts),
    continueSession: (id, prompt, opts) => run(id, prompt, opts, true),
    isSessionActive: id => active.has(id) || adapter.isSessionActive(id),
    stopDesktopSession: stop,
    compactContext: adapter.compactContext.bind(adapter),
    resetSessionContext: adapter.resetSessionContext.bind(adapter),
    getContextUsage: adapter.getContextUsage.bind(adapter),
    async respondToPermission(requestId, result) {
      await decide(requestId, result);
    },
  };

  // Forward only requests belonging to this IM runtime. A browser approval
  // must never be routed to an unrelated conversation.
  const forward = (event: string) => (id: string, ...args: unknown[]) => {
    if (active.has(id)) events.emit(event, id, ...args);
  };
  const onApproval = (id: string, request: PermissionRequest) => {
    const turn = active.get(id);
    if (!turn) return;
    approvals.set(request.requestId, { turn, id, native: true });
    turn.approval = toApproval(request);
    events.emit(Event.Approval, id, request);
    changed(id);
  };
  const onResolved = (id: string, key: string) => {
    const turn = active.get(id);
    if (!turn) return;
    approvals.delete(key);
    if (turn.approval?.id === key) turn.approval = undefined;
    events.emit(Event.Resolved, id, key);
    changed(id);
  };
  adapter.on(Event.Approval, onApproval);
  adapter.on(Event.Resolved, onResolved);
  const listeners = ['message', 'messageUpdate'] as const;
  const detach = listeners.map(event => {
    const listener = forward(event);
    adapter.on(event, listener);
    return () => adapter.off(event, listener);
  });
  return {
    async decideFromBrowser(id: string, key: unknown, allow: unknown, input?: unknown) {
      if (typeof key !== 'string' || typeof allow !== 'boolean' || approvals.get(key)?.id !== id) return false;
      const result = permissionResult(approvals.get(key)?.turn.approval, allow, input);
      return result ? decide(key, result) : false;
    },
    runtime, stopAll: () => Promise.all([...active.keys()].map(id => stop(id))),
    dispose() {
      adapter.off(Event.Error, onError);
      adapter.off(Event.Approval, onApproval);
      adapter.off(Event.Resolved, onResolved);
      for (const remove of detach) remove();
    },
  };
}
