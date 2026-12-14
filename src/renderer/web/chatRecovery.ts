import { CoworkSessionStatusValue as Status, CoworkSubmissionReceiptState as Receipt } from '@shared/cowork/constants';

import { AgentRoute, type AgentSession } from '../../web/agent/constants';
import type { CoworkMessage } from '../types/cowork';
import { apiJson, postJson } from './api';

export type SubmissionReceipt = { sessionId?: string; state: Receipt; message?: CoworkMessage };

export const lookupSubmission = (agentId: string, submissionId: string, sessionId?: string) =>
  apiJson<SubmissionReceipt>(AgentRoute.Submission, {
    ...postJson({ submissionId, sessionId }), signal: AbortSignal.timeout(8_000),
  }, agentId);

const owners = new Map<string, symbol>();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Leave time for the local process to restart. Requests time out separately
// after at most 10s, so even a slow final read finishes within about 45s.
const RETRY_WINDOW_MS = 35_000;

async function readWithBackoff<T>(read: () => Promise<T>, deadline = Date.now() + RETRY_WINDOW_MS) {
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 8_000)) {
    try {
      return await read();
    } catch (error) {
      if (Date.now() + delay > deadline) throw error;
      await pause(delay);
    }
  }
}

export async function recoverSubmission(agentId: string, submissionId: string, sessionId?: string) {
  const deadline = Date.now() + RETRY_WINDOW_MS;
  for (let n = 0; ; n++) {
    const row = await readWithBackoff(() => lookupSubmission(agentId, submissionId, sessionId), deadline);
    if (row.message || row.state === Receipt.Unknown || n >= 2 || Date.now() >= deadline) return row;
    await pause(400 * 2 ** n);
  }
}

/** A replacement socket always wins over a delayed read after disconnection. */
export function claimSession(id: string) {
  const key = Symbol();
  owners.set(id, key);
  const current = () => owners.get(id) === key;
  return {
    current,
    release() { if (current()) owners.delete(id); },
  };
}

export function isWatching(id: string) {
  return owners.has(id);
}

export interface RecoveredChange {
  row: AgentSession;
  added: AgentSession['messages'];
  updated: AgentSession['messages'];
}

export function snapshotText(item: AgentSession['messages'][number]) {
  const outcome = item.metadata?.dshDelivery;
  return outcome ? outcome + '\0' + item.content : item.content;
}

export function recoveredChanges(row: AgentSession, seen: Map<string, string>, after?: string): RecoveredChange {
  const added: AgentSession['messages'] = [];
  const updated: AgentSession['messages'] = [];
  const start = after ? row.messages.findIndex(item => item.messageId === after) : 0;
  if (start >= 0) {
    for (const item of row.messages.slice(start)) {
      if (!item.messageId) continue;
      const previous = seen.get(item.messageId);
      const fingerprint = snapshotText(item);
      if (previous === undefined) added.push(item);
      else if (previous !== fingerprint) updated.push(item);
      seen.set(item.messageId, fingerprint);
    }
  }
  return { row, added, updated };
}

// A chat whose original WebSocket is gone is observed read-only. Never
// replay a tool-bearing prompt to recover its output or an ambiguous receipt.
export async function observeSession(
  agentId: string, id: string, watching: ReturnType<typeof claimSession>, seen: Map<string, string>,
  onUpdate: (change: RecoveredChange) => void, after?: string, delay = 0,
) {
  if (delay) await pause(delay);
  while (watching.current()) {
    const row = await readWithBackoff(async () => watching.current()
      ? apiJson<AgentSession>(AgentRoute.Session(id), { signal: AbortSignal.timeout(10_000) }, agentId)
      : undefined);
    if (!row || !watching.current()) return;
    onUpdate(recoveredChanges(row, seen, after));
    if (!row.running && row.status !== Status.Running) return;
    await pause(1_000);
  }
}
