import { afterEach, expect, test, vi } from 'vitest';

import { CoworkSessionStatusValue as Status, CoworkSubmissionReceiptState as Receipt, desktopRequestId } from '../../shared/cowork/constants';
import { LocalNotice } from '../../shared/localWeb/constants';
import { AgentError, AgentEvent, type AgentMessage, AgentRole, AgentRoute, type AgentSession } from '../../web/agent/constants';
import { isWatching } from './chatRecovery';
import { cowork } from './coworkBridge';

vi.mock('../services/i18n', () => ({ i18nService: { t: (key: string) => key } }));
vi.mock('./workspace', () => ({ captureOfficeTarget: () => undefined }));
vi.mock('./sessionTools', () => ({ createSessionTools: () => ({}) }));
vi.mock('./agents', () => ({ listAgents: async () => [] as unknown[] }));

const sessionId = 'web-socket-test';
const submissionId = '6f7b4527-0064-4247-828d-ea39d44aef63';
const requestId = desktopRequestId(submissionId);
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const unsubscribe of cleanup.splice(0)) unsubscribe();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function start() {
  vi.stubGlobal('location', { host: 'localhost' });
  const sent = vi.fn();
  const clients: Client[] = [];
  class Client {
    constructor() { clients.push(this); }
    onopen!: () => void;
    onmessage!: (frame: { data: string }) => Promise<void>;
    onclose!: () => void;
    onerror!: () => void;
    send = sent;
    close = vi.fn();
  }
  vi.stubGlobal('WebSocket', Client);
  const ready = cowork.continueSession({ sessionId, submissionId, prompt: 'Original' });
  const current = clients[0];
  current.onopen();
  const receive = (packet: object) => current.onmessage({ data: JSON.stringify(packet) });
  return { ready, sent, receive, socket: current };
}

const opened = { type: AgentEvent.Session, id: sessionId, messageId: submissionId, requestId };
const disconnect = { type: AgentEvent.Error, error: AgentError.Network };
function snapshot(status: AgentSession['status'], ...messages: AgentMessage[]): Response {
  return Response.json({
    id: sessionId, title: 'Chat', running: status === Status.Running, updatedAt: 8, status,
    messages: [{ role: AgentRole.User, messageId: submissionId, content: 'Original' }, ...messages],
  });
}

function listeners() {
  const completed = vi.fn();
  const failed = vi.fn();
  const status = vi.fn();
  const message = vi.fn();
  const update = vi.fn();
  cleanup.push(cowork.onStreamComplete(completed), cowork.onStreamError(failed), cowork.onStreamSessionStatus(status),
    cowork.onStreamMessage(message), cowork.onStreamMessageUpdate(update));
  return { completed, failed, status, message, update };
}

test('a network frame followed by socket error and close starts only one read-only observer', async () => {
  vi.useFakeTimers();
  const answer = { role: AgentRole.Assistant, messageId: 'answer', content: 'partial' };
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(snapshot(Status.Running, answer))
    .mockResolvedValueOnce(snapshot(Status.Completed, { ...answer, content: 'complete' }));
  vi.stubGlobal('fetch', fetch);
  const { sent, receive, socket } = start();
  await receive(opened);
  await receive({ type: AgentEvent.Delta, messageId: 'answer', text: answer.content });
  const { completed, failed, message, update } = listeners();
  await receive(disconnect);
  socket.onerror();
  socket.onclose();
  await vi.runAllTimersAsync();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(Array(3).fill(AgentRoute.Session(sessionId)));
  expect(sent).toHaveBeenCalledOnce();
  expect(message).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'answer', content: 'complete' }));
  expect(completed).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
  expect(isWatching(sessionId)).toBe(false);
});

test('a restarted service leaves the queue idle and shows the same localized notice in history', async () => {
  vi.useFakeTimers();
  const notice = { role: AgentRole.System, messageId: 'notice', metadata: { kind: LocalNotice.Interrupted }, content: '' };
  vi.stubGlobal('fetch', vi.fn(async () => snapshot(Status.Idle, notice)));
  const { receive, socket } = start();
  await receive(opened);
  const { completed, failed, status, message } = listeners();
  socket.onclose();
  await vi.runAllTimersAsync();
  expect(message).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    message: expect.objectContaining({ id: notice.messageId, content: 'webSessionInterrupted' }),
  }));
  expect((await cowork.getSession(sessionId)).session?.messages[1].content).toBe('webSessionInterrupted');
  expect(status).toHaveBeenCalledExactlyOnceWith({ sessionId, status: Status.Idle });
  expect(completed).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

test('unreachable local service yields one actionable error after bounded retries', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  const { receive, socket } = start();
  await receive(opened);
  const { completed, failed } = listeners();
  socket.onerror();
  socket.onclose();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(failed).toHaveBeenCalledExactlyOnceWith({ sessionId, error: 'webOffline' });
  expect(completed).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(7);
  expect(isWatching(sessionId)).toBe(false);
});

test('a socket lost before the session event first checks the original receipt without resubmitting', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ sessionId, state: Receipt.Accepted,
    message: { id: submissionId, metadata: { requestId } } }))
    .mockResolvedValueOnce(snapshot(Status.Completed));
  vi.stubGlobal('fetch', fetch);
  const { sent, socket, ready } = start();
  const accepted = vi.fn();
  cleanup.push(cowork.onStreamSubmissionAccepted(accepted));
  socket.onclose();
  await vi.runAllTimersAsync();
  expect((await ready).success).toBe(true);
  expect(accepted).toHaveBeenCalledExactlyOnceWith({ sessionId, requestId });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([AgentRoute.Submission, AgentRoute.Session(sessionId)]);
  expect(sent).toHaveBeenCalledOnce();
});

test('a terminal network issue and a model failure stay distinct from local service downtime', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(snapshot(Status.Error));
  vi.stubGlobal('fetch', fetch);
  const { completed, failed } = listeners();
  const first = start();
  await first.receive(opened);
  await first.receive(disconnect);
  await vi.runAllTimersAsync();
  expect(failed).toHaveBeenCalledExactlyOnceWith({ sessionId, error: 'webNetwork' });
  const next = start();
  await next.receive(opened);
  await next.receive({ type: AgentEvent.Error, error: AgentError.Provider });
  next.socket.onclose();
  await vi.runAllTimersAsync();
  expect(failed).toHaveBeenLastCalledWith({ sessionId, error: 'webModelFailed' });
  expect(fetch).toHaveBeenCalledOnce();
  expect(completed).not.toHaveBeenCalled();
});

test('the UI waits for native admission and a manual stop leaves queued prompts on hold', async () => {
  const accepted = vi.fn();
  const completed = vi.fn();
  const status = vi.fn();
  cleanup.push(cowork.onStreamSubmissionAccepted(accepted), cowork.onStreamComplete(completed), cowork.onStreamSessionStatus(status));
  const { ready, sent, receive } = start();
  expect(JSON.parse(sent.mock.calls[0][0]).input.submissionId).toBe(submissionId);
  await receive({ type: AgentEvent.Session, id: sessionId, messageId: submissionId, requestId });
  expect((await ready).success).toBe(true);
  expect(accepted).not.toHaveBeenCalled();
  await receive({ type: AgentEvent.Accepted, requestId });
  expect(accepted).toHaveBeenCalledWith({ sessionId, requestId });
  await receive({ type: AgentEvent.Error, error: AgentError.Cancelled });
  expect(status).toHaveBeenCalledWith({ sessionId, status: Status.Idle });
  expect(completed).not.toHaveBeenCalled();
});

test('a stale cancellation cannot idle a newer continuation in the same session', async () => {
  const completed = vi.fn();
  const status = vi.fn();
  cleanup.push(cowork.onStreamComplete(completed), cowork.onStreamSessionStatus(status));
  const first = start();
  await first.receive({ type: AgentEvent.Session, id: sessionId });
  const next = start();
  await next.receive({ type: AgentEvent.Session, id: sessionId });
  await first.receive({ type: AgentEvent.Error, error: AgentError.Cancelled });
  expect(status).not.toHaveBeenCalled();
  await next.receive({ type: AgentEvent.Done });
  expect(completed).toHaveBeenCalledTimes(1);
});
