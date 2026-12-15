import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { Decision, ModelRole, Specialist, State } from '../contract';
import type { Agent } from './agent';
import { sampler } from './metrics';
import { modelQueue } from './modelQueue';
import { atomic, Conflict, createRuns } from './runs';
import { createTasks } from './tasks';
import { Tool } from './workspace';

function fixture(run: Agent['run']) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE turns(session,prompt,answer); CREATE TABLE native_sessions(session PRIMARY KEY,native)');
  const agent = { ready: () => true, snapshot: { version: 'test', tools: [] }, run,
    cancel: async () => ({ accepted: true }), create: async () => crypto.randomUUID() };
  const runs = createRuns(db, agent, 'model', 'provider');
  return { db, runs, tasks: createTasks(db, runs) };
}

test('a pending write holds its task, while only explicit independent reads can pass', async () => {
  vi.stubEnv('TASK_CONCURRENCY', '2');
  vi.stubEnv('SCHEDULED_AUTO_APPROVE', 'mcp__example__tool');
  const seen: string[] = [];
  const { db, runs, tasks } = fixture(async function* (_, prompt, _signal, _key, dispatch, accepted,
    _observe, _context, _model, _meter, authorize, readOnly) {
    dispatch();
    accepted();
    seen.push(prompt);
    if (readOnly) {
      expect(await authorize!(Tool.list, {})).toBe(true);
      expect(await authorize!(Tool.write, {})).toBe(false);
      expect(await authorize!('mcp__example__tool', {})).toBe(false);
    } else if (prompt === 'first') await authorize!(Tool.write, {});
    yield 'answer';
  });
  try {
    const add = (name: string, readOnly = false) => tasks.add(name, '* * * * *', 'UTC', null, readOnly);
    const first = add('first'), second = add('second');
    expect(() => tasks.add('invalid', '* * * * *', 'UTC', 'file.txt', true)).toThrow(SyntaxError);
    db.exec('UPDATE tasks SET due=1');
    const pending = tasks.tick();
    await vi.waitFor(() => expect(runs.approvals.list()).toHaveLength(1));
    const independent = add('independent', true);
    db.prepare('UPDATE tasks SET due=2 WHERE id=?').run(independent);
    expect(() => tasks.manual(first, 'again')).toThrow(Conflict);
    expect(() => tasks.manual(second, 'other')).toThrow(Conflict);
    await tasks.tick();
    expect(seen).toEqual(['first', 'independent']);
    expect(runs.page(independent, 100)[0].status).toBe(State.done);
    expect(runs.page(second, 100)).toHaveLength(0);
    const [approval] = runs.approvals.list();
    runs.approvals.decide(approval.id, approval.runId, Decision.deny);
    await pending;
    await tasks.tick();
    expect(seen).toEqual(['first', 'independent', 'second']);
  } finally { runs.approvals.cancel(); await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});

test('reserved main slot, queued cancellation, timeout and repeated release never leak permits', async () => {
  const record = vi.fn();
  const queue = modelQueue(2, record);
  const signal = new AbortController().signal;
  const release = await queue.acquire(ModelRole.specialist, signal);
  const cancelled = new AbortController();
  const blocked = queue.acquire(ModelRole.specialist, cancelled.signal);
  const waiting = queue.acquire(ModelRole.specialist, signal);
  const main = await queue.acquire(ModelRole.main, signal);
  expect(queue.status()).toEqual({ limit: 2, active: 2, queued: 2 });
  cancelled.abort();
  await expect(blocked).rejects.toThrow();
  await expect(queue.acquire(ModelRole.gateway, AbortSignal.timeout(10))).rejects.toThrow();
  release();
  release();
  const next = await waiting;
  expect(queue.status().active).toBe(2);
  main();
  next();
  expect(queue.status().active).toBe(0);
  expect(record.mock.calls.filter(c => c[2])).toHaveLength(2);
});

test('cancelled queued main turns never dispatch and the next run can start', async () => {
  vi.stubEnv('MODEL_CONCURRENCY', '1');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const { db, runs } = fixture(async function* (_, prompt, _signal, _key, dispatch) {
    calls.push(prompt);
    dispatch();
    await gate;
    yield 'ok';
  });
  try {
    const [first, cancelled, last] = ['one', 'two', 'three'].map(prompt => atomic(db, () => runs.claim({ prompt })));
    runs.launch(first);
    runs.launch(cancelled);
    runs.launch(last);
    await vi.waitFor(() => expect(runs.quota.status().queued).toBe(2));
    runs.cancel(runs.get(cancelled.id)!);
    await runs.wait(cancelled.id);
    expect(runs.get(cancelled.id)).toMatchObject({ status: State.cancelled, dispatched: 0 });
    release();
    await runs.drain();
    expect(calls).toEqual(['one', 'three']);
    expect(runs.quota.status().active).toBe(0);
  } finally { release(); await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});

test('eight three-specialist chats share one account budget and queued cancellation frees capacity', async () => {
  vi.stubEnv('MODEL_CONCURRENCY', '3');
  const team = Object.values(Specialist);
  let active = 0, peak = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { db, runs } = fixture(async function* (_, _prompt, signal, _request, dispatch, accepted,
    _observe, _context, _model, meter, _authorize, specialist) {
    dispatch();
    accepted();
    active++;
    peak = Math.max(peak, active);
    try {
      if (specialist) await gate;
      signal.throwIfAborted();
      meter?.(1, 2);
      yield 'done';
    } finally { active--; }
  });
  try {
    const work = Array.from({ length: 8 }, () => atomic(db, () => runs.claim({ prompt: 'research', team })));
    work.forEach(r => runs.launch(r));
    await vi.waitFor(() => expect(runs.quota.status().queued).toBe(22));
    expect(peak).toBe(2);
    const last = work.at(-1)!;
    runs.cancel(runs.get(last.id)!);
    await runs.wait(last.id);
    expect(runs.get(last.id)?.status).toBe(State.cancelled);
    expect(runs.quota.status().queued).toBe(19);
    release();
    await runs.drain();
    expect(peak).toBeLessThanOrEqual(3);
    expect(runs.quota.status()).toMatchObject({ active: 0, queued: 0 });
    expect(sampler(db, '.')('model', [], 0).providers).toEqual([
      expect.objectContaining({ provider: 'provider', admitted: 28, cancelled: 3, input: 28, output: 56 }),
    ]);
  } finally { release(); await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});
