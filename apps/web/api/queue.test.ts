import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { Decision, Failure, ModelRole, Phase, Specialist, State } from '../contract';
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

test('approval yields the only model permit, then waits for an independent read to release it', async () => {
  vi.stubEnv('MODEL_CONCURRENCY','1');
  vi.stubEnv('TASK_CONCURRENCY','2');
  let done!: () => void;
  const gate = { promise: new Promise<void>(resolve => { done = resolve; }), resolve: () => done() };
  const events: string[] = [];
  const { db, runs, tasks } = fixture(async function* (_, prompt, _signal, _key, dispatch, accepted,
    _observe, _context, _model, _meter, authorize, readOnly) {
    dispatch(); accepted();
    if (readOnly) { events.push(prompt); await gate.promise; }
    else if (await authorize!(Tool.write,{})) events.push(prompt);
    yield 'ok';
  });
  try {
    const write = tasks.add('writer','* * * * *','UTC');
    db.exec('UPDATE tasks SET due=1');
    const first = tasks.tick();
    await vi.waitFor(() => expect(runs.approvals.list()).toHaveLength(1));
    const read = tasks.add('reader','* * * * *','UTC',null,true);
    db.prepare('UPDATE tasks SET due=2 WHERE id=?').run(read);
    const second = tasks.tick();
    await vi.waitFor(() => expect(events).toEqual(['reader']));
    expect(runs.page(write, 100)[0].phase).toBe(Phase.approval);
    const [approval] = runs.approvals.list();
    runs.approvals.decide(approval.id,approval.runId,Decision.allow);
    await vi.waitFor(() => expect(runs.quota.status().queued).toBe(1));
    expect(events).toEqual(['reader']);
    gate.resolve();
    await Promise.all([first,second]);
    expect(events).toEqual(['reader','writer']);
    expect(runs.quota.status()).toEqual({ limit:1, active:0, queued:0 });
  } finally { gate.resolve(); runs.approvals.cancel(); await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});

test('task token limit stops further work and prioritizes urgent jobs without changing schedule identity', async () => {
  const { db, runs, tasks } = fixture(async function* (_id,_prompt,_signal,_key,dispatch,accepted,
    _observe,_context,_model,meter) {
    dispatch(); accepted(); meter!(5,7); yield 'answer';
  });
  try {
    expect(() => tasks.add('bad','* * * * *','UTC',null,false,{ seconds: 181 })).toThrow();
    const normal = tasks.add('normal','* * * * *','UTC');
    const urgent = tasks.add('urgent','* * * * *','UTC',null,false,{ priority: 2, tokens: 10 });
    db.exec('UPDATE tasks SET due=1');
    await tasks.tick();
    expect(runs.page(urgent, 100)[0]).toMatchObject({ failure: Failure.budget, scheduledAt: 1 });
    expect(runs.page(normal, 100)).toHaveLength(0);
    expect(runs.quota.status().active).toBe(0);
  } finally { await runs.drain(); db.close(); }
});

test('checkpoint recovery reuses the specialist output and keeps elapsed time, token and USD usage', async () => {
  vi.stubEnv('RUN_MAX_TOKENS', '12');
  vi.stubEnv('RUN_MAX_USD', '1');
  vi.stubEnv('MODEL_PRICING', '{"model":{"input":1,"output":2}}');
  const prompts: string[] = [];
  const { db, runs } = fixture(async function* (_, prompt, _signal, _key, dispatch, accepted,
    _observe, _context, _model, meter, _authorize, specialist) {
    prompts.push((specialist ? 'specialist' : 'main') + prompt);
    dispatch(); accepted(); meter!(1, 2); yield 'ok';
  });
  try {
    const checkpoint = (tokens: number, usd: number, age = 0) => {
      const run = runs.claim({ prompt: 'summarize', team: [Specialist.analyst] });
      db.prepare('UPDATE task_runs SET checkpoint=?,meteredTokens=?,meteredUsd=?,started=? WHERE id=?')
        .run('notes', tokens, usd, Date.now() - age, run.id);
      return run.id;
    };
    const normal = checkpoint(7, 0.01);
    const expired = checkpoint(1, 0.01, 181000);
    const expensive = checkpoint(1, 2);
    const overrun = checkpoint(11, 0.01);
    runs.recover();
    runs.resume();
    await runs.drain();
    expect(prompts).toHaveLength(2);
    expect(prompts.every(p => p.startsWith('mainnotes'))).toBe(true);
    expect(runs.get(normal)).toMatchObject({status:State.done, meteredTokens:10, checkpoint:null});
    expect(runs.get(normal)?.meteredUsd).toBeCloseTo(0.010005,8);
    expect(runs.get(expired)).toMatchObject({status:State.failed, failure:Failure.timeout, dispatched:0});
    expect(runs.get(expensive)).toMatchObject({status:State.failed, failure:Failure.budget, dispatched:0});
    expect(runs.get(overrun)).toMatchObject({status:State.review, failure:Failure.budget, meteredTokens:14});
  } finally { await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});

test('task model routing rejects unknown models and routes only the configured task type', () => {
  const db = new DatabaseSync(':memory:');
  try {
    vi.stubEnv('TASK_MODELS','{"team":"absent"}');
    expect(() => createRuns(db,undefined,'model')).toThrow('Invalid TASK_MODELS');
    vi.stubEnv('TASK_MODELS','{"team":"model"}');
    const runs = createRuns(db,undefined,'model');
    runs.selectModel('other');
    expect(JSON.parse(runs.claim({prompt:'plain'}).snapshot).model).toBe('other');
    expect(JSON.parse(runs.claim({prompt:'team',team:[Specialist.planner]}).snapshot).model).toBe('model');
  } finally { db.close(); vi.unstubAllEnvs(); }
});

test('parallel approvals resume with one shared permit only after both have settled', async () => {
  vi.stubEnv('MODEL_CONCURRENCY','1');
  const results: boolean[] = [];
  const { db, runs } = fixture(async function* (_, _prompt, _signal, _request, dispatch, accepted,
    _observe, _context, _model, _meter, authorize) {
    dispatch(); accepted();
    await Promise.all([1,2].map(async n => results.push(await authorize!(Tool.write,{n}))));
    expect(runs.quota.status().active).toBe(1);
    yield 'ok';
  });
  try {
    const run = runs.claim({prompt:'two approvals'});
    runs.launch(run);
    await vi.waitFor(() => expect(runs.approvals.list()).toHaveLength(2));
    const [one,two] = runs.approvals.list();
    runs.approvals.decide(one.id,run.id,Decision.allow);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(results).toEqual([]);
    expect(runs.quota.status().active).toBe(0);
    runs.approvals.decide(two.id,run.id,Decision.deny);
    await runs.drain();
    expect(results.sort()).toEqual([false,true]);
    expect(runs.get(run.id)?.status).toBe(State.done);
    expect(runs.quota.status().active).toBe(0);
  } finally { runs.approvals.cancel(); await runs.drain(); db.close(); vi.unstubAllEnvs(); }
});
