import type { DshTypertClient } from '../../../src/main/libs/dsh/dshTypertClient';
import { DshOpsAction } from '../../../src/shared/dshEngine/hostConstants';
import { GuidanceState } from '../contract';
import type { Steering } from './guidance';

const Native = { user: 'user', queued: 'queued', running: 'running', succeeded: 'succeeded', cancelled: 'cancelled' } as const;

export function dshSteering(client: DshTypertClient, sessionId: string, requestId: string, signal: AbortSignal, channel?: Steering) {
  const ids: string[] = [];
  const pending = new Map<string, { consumed: boolean; settle: (status: GuidanceState) => void }>();
  const admissions: Promise<void>[] = [];
  let open = false;
  function connect() {
    open = true;
    channel?.connect((id, text, settle) => {
      if (!open || signal.aborted) return settle(GuidanceState.undelivered);
      ids.push(id);
      pending.set(id, { consumed: false, settle });
      let dispatched = false;
      admissions.push(client.promptSession({
        sessionId, requestId: id, mode: 'steer', content: [{ type: 'text', text }],
      }, () => {
        signal.throwIfAborted();
        if (!open) throw new Error('Turn ended');
        dispatched = true;
      }).then(result => {
        if (!result.accepted && pending.delete(id)) settle(GuidanceState.undelivered);
      }, () => {
        // An interrupted admission can still be proven by the event stream.
        if (!dispatched && pending.delete(id)) settle(GuidanceState.undelivered);
      }));
    });
  }
  function user(source?: { kind?: string; rpcId?: string }) {
    const item = source?.kind === Native.user && source.rpcId && pending.get(source.rpcId);
    if (!item || item.consumed) return false;
    item.consumed = true;
    return true;
  }
  function assistant() {
    // Admission alone says nothing about model delivery. Wait for the linked
    // user/message and a subsequent assistant response on this native session.
    for (const [id, item] of pending) {
      if (!item.consumed) continue;
      item.settle(GuidanceState.delivered);
      pending.delete(id);
    }
  }
  async function more() {
    open = false;
    if (!pending.size) return false;
    await Promise.all(admissions);
    // A steer crossing turn/end may wake a new turn. Keep the same observer,
    // approval policy, quota and deadline until that exact input settles.
    for (const [id, item] of pending) {
      if (item.consumed) throw new Error('Unconfirmed model response');
      const proof = await client.callOps(DshOpsAction.InspectRemoteTurn,
        { sessionId, requestId: id }, AbortSignal.any([signal, AbortSignal.timeout(4000)]));
      if (proof.accepted && (proof.status === Native.queued || proof.status === Native.running || proof.status === Native.succeeded)) {
        open = true;
        return true;
      }
      if (proof.status !== Native.cancelled) throw new Error('Unconfirmed steer');
      item.settle(GuidanceState.undelivered);
      pending.delete(id);
    }
    return false;
  }
  async function cancel() {
    open = false;
    if (!ids.length) return client.cancelSession(sessionId);
    await client.callOps(DshOpsAction.CancelDesktopTurn, { sessionId, requestId, localSteerIds: ids });
    return { accepted: true };
  }
  function close() { open = false; channel?.disconnect(); }
  return { connect, user, assistant, more, cancel, close };
}
