import { afterEach, expect, test, vi } from 'vitest';

import { CoworkSessionStatusValue as Status, CoworkSubmissionReceiptState as Receipt } from '../../shared/cowork/constants';
import { DshDeliveryOutcome } from '../../shared/dshEngine/hostConstants';
import { AgentRole, AgentRoute, type AgentSession } from '../../web/agent/constants';
import { claimSession, isWatching, observeSession, recoveredChanges, recoverSubmission } from './chatRecovery';

const id = 'web-session';
const sample = (): AgentSession => ({
  id, title: 'Conversation', running: true, status: Status.Running, updatedAt: 10,
  messages: [
    { messageId: 'old', role: AgentRole.User, content: 'old' },
    { messageId: 'submit', role: AgentRole.User, content: 'new' },
    { messageId: 'answer', role: AgentRole.Assistant, content: 'first' },
  ],
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a detached stream appends new bubbles and replaces partial content without duplicating history', () => {
  const row = sample();
  const seen = new Map<string, string>();
  const change = () => recoveredChanges(row, seen, 'submit');
  expect(change().added.map(item => item.messageId)).toEqual(['submit', 'answer']);
  expect(change().added).toEqual([]);
  row.messages[1].metadata = { dshDelivery: DshDeliveryOutcome.Interrupted };
  row.messages[2].content += ' and second';
  row.messages.push({ messageId: 'tail', role: AgentRole.User, content: 'new guidance' });
  const next = change();
  expect(next.updated.map(item => item.messageId)).toEqual(['submit', 'answer']);
  expect(next.added.map(item => item.messageId)).toEqual(['tail']);
  expect(change().updated).toEqual([]);
});

test('socket replacement fences a delayed snapshot and only the new owner can release it', async () => {
  const active = claimSession(id);
  let respond!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { respond = resolve; });
  vi.stubGlobal('fetch', () => response);
  const apply = vi.fn();
  const following = observeSession('main', id, active, new Map(), apply);
  const newer = claimSession(id);
  respond(Response.json(sample()));
  await following;
  expect(apply).not.toHaveBeenCalled();
  active.release();
  expect(isWatching(id)).toBe(true);
  newer.release();
  expect(isWatching(id)).toBe(false);
});

test('a replacement connection suppresses the next scheduled read during an outage', async () => {
  vi.useFakeTimers();
  const active = claimSession(id);
  const transport = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', transport);
  const apply = vi.fn();
  const following = observeSession('main', id, active, new Map(), apply);
  await vi.advanceTimersByTimeAsync(500);
  const next = claimSession(id);
  await vi.runAllTimersAsync();
  await following;
  expect(transport).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();
  expect(isWatching(id)).toBe(true);
  next.release();
});

test('slow local reads share the retry deadline without keeping an offline chat open indefinitely', async () => {
  vi.useFakeTimers();
  const active = claimSession(id);
  const transport = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 10_000));
    throw new DOMException('Timeout', 'TimeoutError');
  });
  vi.stubGlobal('fetch', transport);
  const start = Date.now();
  const following = expect(observeSession('main', id, active, new Map(), vi.fn()))
    .rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.runAllTimersAsync();
  await following;
  active.release();
  expect(Date.now() - start).toBeLessThanOrEqual(45_000);
  expect(transport).toHaveBeenCalledTimes(3);
});

test('transient network failures retry only the submission query, never the prompt', async () => {
  vi.useFakeTimers();
  const receipt = { sessionId: id, state: Receipt.Accepted, message: { id: 'submit' } };
  const transport = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ state: Receipt.Pending }))
    .mockResolvedValueOnce(Response.json(receipt));
  vi.stubGlobal('fetch', transport);
  const recovery = recoverSubmission('main', 'submit', id);
  await vi.runAllTimersAsync();
  expect(await recovery).toEqual(receipt);
  expect(transport.mock.calls.map(args => args[0])).toEqual(Array(3).fill(AgentRoute.Submission));
});
