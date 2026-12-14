import { readSubmissionReceipt } from '../../main/ipcHandlers/cowork/submissionReceipt';
import { CoworkSubmissionReceiptState, desktopRequestId, desktopSubmissionMessageId } from '../../shared/cowork/constants';
import { DshDeliveryOutcome, DshOpsAction } from '../../shared/dshEngine/hostConstants';
import { AgentEvent, AgentRole } from './constants';
import type { Harness } from './harness';
import { sessionMessage } from './messages';
import type { SessionStore } from './store';
import type { Turn } from './turn';

export const isSubmissionId = (id: unknown): id is string =>
  typeof id === 'string' && desktopSubmissionMessageId(desktopRequestId(id)) === id;

export function submissionSession(store: SessionStore, submissionId: string) {
  const row = store.db.prepare('SELECT m.sessionId FROM messages m JOIN sessions s ON s.id=m.sessionId WHERE m.id=? AND m.role=? AND s.agentId=? LIMIT 1')
    .get(submissionId, AgentRole.User, store.options.agentId) as { sessionId: string } | undefined;
  return row?.sessionId;
}

export function retryable(store: SessionStore, id: string, messageId: string, text: string) {
  const message = store.getLatestUserMessage(id);
  return message?.id === messageId && message.content === text
    && message.metadata?.submissionOwner === store.options.agentId
    && message.metadata.requestId === desktopRequestId(messageId)
    && message.metadata.dshDelivery === DshDeliveryOutcome.Unsent;
}

// WebSocket delivery and native admission are distinct. Only a DSH acknowledgement
// (or DSH's request-specific evidence) makes this receipt accepted.
export async function submissionReceipt(
  store: SessionStore, harness: Harness, running: Map<string, Turn>, submissionId: string, sessionId?: string,
) {
  const id = sessionId ?? submissionSession(store, submissionId);
  if (!id) return { state: CoworkSubmissionReceiptState.Missing };
  const receipt = await readSubmissionReceipt({
    epoch: () => store.options.agentId,
    canRead: () => store.db.open && !!store.row(id),
    getMessage: (key, messageId) => store.getMessage(key, messageId),
    preparing: key => running.has(key),
    nativeAccepted: async (key, requestId) => {
      if (store.getMessage(key, submissionId)?.metadata?.webAccepted === true) return true;
      const native = harness.adapter.resolveExistingDshSessionId(key);
      if (!native || !harness.host.isReady()) return undefined;
      const evidence = await harness.host.getClient().callOps(DshOpsAction.InspectRemoteTurn,
        { sessionId: native, requestId }, AbortSignal.timeout(4_000));
      return evidence.accepted === true;
    },
    sanitize: row => {
      const message = sessionMessage(row);
      return message && { id: row.id, type: row.type, content: row.content, timestamp: row.timestamp, metadata: message.metadata };
    },
  }, id, submissionId);
  return { sessionId: id, ...receipt };
}

export function markAccepted(store: SessionStore, id: string, requestId: string, turn: Turn) {
  const key = desktopSubmissionMessageId(requestId);
  if (!key) return;
  const row = store.getMessage(id, key);
  if (row?.metadata?.requestId !== requestId || row.metadata.webAccepted) return;
  store.updateMessageContent(id, key, row.content, { webAccepted: true });
  turn.sendChatEvent({ type: AgentEvent.Accepted, requestId });
}

export function markDelivery(store: SessionStore, id: string, key: string, turn: Turn, outcome: DshDeliveryOutcome) {
  const row = store.getMessage(id, key);
  if (!row || row.metadata?.webAccepted || row.metadata?.dshDelivery) return;
  store.updateMessageContent(id, key, row.content, { dshDelivery: outcome });
  turn.sendChatEvent({ type: AgentEvent.Delivery, message: sessionMessage({
    ...row, metadata: { ...row.metadata, dshDelivery: outcome },
  }) });
}
