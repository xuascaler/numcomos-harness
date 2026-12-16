import { linkSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { State } from '../contract';
import { atomic, Conflict, createRuns } from './runs';
import { createTasks } from './tasks';
import { Workspace } from './workspace';

test('nested workspace blocks traversal, directory links and multiply linked files', () => {
  const root = mkdtempSync(join(tmpdir(), 'nested-'));
  try {
    const files = new Workspace(join(root, 'work'));
    files.mkdir('资料');
    files.write('资料/demo.txt', 'hello');
    for (const file of ['资料/Doc.DOCX', 'sheet.xlsx', 'slides.pptx']) {
      expect(() => files.create(file, 'text')).toThrow(RangeError);
      files.upload(file, Buffer.from([1, 2]));
      expect(() => files.write(file, 'text')).toThrow(RangeError);
      expect(files.download(file)).toEqual(Buffer.from([1, 2]));
      files.remove(file);
    }
    expect(files.list('资料')).toEqual(['资料/demo.txt']);
    expect(files.read('资料/demo.txt')).toBe('hello');
    expect(() => files.remove('资料')).toThrow();
    expect(() => files.write('资料/../escaped', 'x')).toThrow();
    linkSync(join(files.root, '资料/demo.txt'), join(root, 'outside'));
    symlinkSync(root, join(files.root, 'linked'), 'junction');
    expect(files.list()).toEqual(['资料/']);
    expect(files.list('资料')).toEqual([]);
    expect(() => files.read('资料/demo.txt')).toThrow();
    expect(() => files.write('linked/escaped', 'x')).toThrow();
    expect(() => files.remove('linked/outside')).toThrow();
  } finally { rmSync(root, { recursive: true }); }
});

test('workspace permits UTF-8 text and rejects traversal and oversized replacements', () => {
  const root = mkdtempSync(join(tmpdir(), 'lobster-files-'));
  try {
    const files = new Workspace(root);
    const name = '测试.txt';
    files.write(name, '一');
    expect(files.list()).toEqual([name]);
    expect(() => files.write(name, 'a'.repeat(512001))).toThrow();
    expect(files.read(name)).toBe('一');
    for (const bad of ['../web.sqlite', '/tmp/file', '..\\web.sqlite', '.env', 'nested/test']) {
      expect(() => files.read(bad)).toThrow(RangeError);
      expect(() => files.write(bad, 'test')).toThrow(RangeError);
      expect(() => files.remove(bad)).toThrow(RangeError);
    }
    files.remove(name);
    expect(files.list()).toEqual([]);
  } finally { rmSync(root, { recursive: true }); }
});

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE turns(session,prompt,answer); CREATE TABLE native_sessions(session PRIMARY KEY,native)');
  const create = vi.fn(async () => 'native');
  const agent = {
    snapshot: { version: 'test', tools: [] }, ready: () => true, create, cancel: async () => ({ accepted: true }),
    async *run(_id: string, _prompt: string, _signal: AbortSignal, _request: string, dispatch: () => void) {
      dispatch();
      yield 'answer';
    },
  };
  const runs = createRuns(db, agent, 'model');
  return { db, agent, runs, tasks: createTasks(db, runs) };
}

test('restart recovers due tasks once and prevents overlap', async () => {
  const { db, agent, tasks: first } = fixture();
  expect(() => first.add('test', 'invalid', 'UTC')).toThrow();
  const id = first.add('test', '* * * * *', 'Asia/Shanghai');
  db.prepare('UPDATE tasks SET due=0').run();
  const restored = createTasks(db, createRuns(db, agent, 'model'));
  const pending = restored.tick();
  expect(restored.remove(id)).toBe(0);
  await Promise.all([pending, restored.tick()]);
  await restored.tick();
  expect(agent.create).toHaveBeenCalledTimes(1);
  expect(restored.list()[0]).toMatchObject({ status: State.done, result: expect.any(String) });
  expect(restored.remove(id)).toBe(1);
  db.close();
});

test('failed runs advance the schedule and record the failure', async () => {
  const { db, tasks, agent } = fixture();
  agent.create.mockRejectedValueOnce(new Error());
  tasks.add('test', '0 9 * * *', 'UTC');
  db.prepare('UPDATE tasks SET due=0').run();
  await tasks.tick();
  expect(tasks.list()[0].status).toBe(State.failed);
  expect(Number(tasks.list()[0].due)).toBeGreaterThan(Date.now());
  db.close();
});

test('run history survives failure, duplicate manual submission and deletion', async () => {
  const { db, tasks, runs, agent } = fixture();
  const id = tasks.add('test', '* * * * *', 'UTC');
  const first = tasks.manual(id, 'one');
  expect(tasks.manual(id, 'one')).toBe(first);
  expect(() => tasks.manual(id, 'other')).toThrow(Conflict);
  await runs.drain();
  agent.create.mockRejectedValueOnce(new Error());
  await runs.wait(tasks.manual(id, 'two'));
  expect(tasks.list()[0].result).toBe(runs.get(first)?.session);
  await runs.wait(tasks.manual(id, 'three'));
  expect(tasks.manual(id, 'one')).toBe(first);
  expect(agent.create).toHaveBeenCalledTimes(3);
  tasks.remove(id);
  expect(runs.page(id, Infinity).map(row => row.status)).toEqual([State.done, State.failed, State.done]);
  runs.erase(runs.get(first)!.session);
  expect(runs.get(first)?.deleted).toBe(1);
  expect(runs.events(first, 0)).toEqual([]);
  db.close();
});

test('failed result transaction rolls back and restart commits checkpoint without calling DSH', async () => {
  const { db, tasks, agent, runs } = fixture();
  const id = tasks.add('test', '* * * * *', 'UTC');
  db.exec(`CREATE TRIGGER fail_commit BEFORE UPDATE OF result ON tasks
    WHEN NEW.result IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected'); END`);
  const run = tasks.manual(id, 'key');
  await runs.drain();
  expect(db.prepare('SELECT * FROM turns').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM native_sessions').all()).toHaveLength(0);
  expect(runs.get(run)?.answer).toBe('answer');
  db.exec('DROP TRIGGER fail_commit');
  const restored = createRuns(db, agent, 'model');
  restored.recover();
  restored.resume();
  restored.resume();
  expect(restored.get(run)?.status).toBe(State.done);
  expect(db.prepare('SELECT * FROM turns').all()).toHaveLength(1);
  expect(agent.create).toHaveBeenCalledTimes(1);
  db.close();
});

test('pre-dispatch recovery is safe, uncertain work pauses only its owner task', async () => {
  const { db, agent, tasks, runs } = fixture();
  const taskId = tasks.add('test', '* * * * *', 'UTC');
  const orphan = atomic(db, () => runs.claim({ taskId, prompt: 'test' }));
  db.prepare('UPDATE task_runs SET dispatched=1 WHERE id=?').run(orphan.id);
  const safe = atomic(db, () => runs.claim({ prompt: 'safe' }));
  const restored = createRuns(db, agent, 'model');
  restored.recover();
  restored.resume();
  await restored.drain();
  expect(restored.get(safe.id)?.status).toBe(State.done);
  expect(restored.get(orphan.id)?.status).toBe(State.review);
  expect(agent.create).toHaveBeenCalledTimes(1);
  expect(() => tasks.manual(taskId, 'blocked')).toThrow(Conflict);
  restored.acknowledge(restored.get(orphan.id)!);
  expect(tasks.list()[0].status).toBe(State.archived);
  expect(agent.create).toHaveBeenCalledTimes(1);
  db.close();
});

test('the same scheduled occurrence cannot be dispatched twice', async () => {
  const { db, tasks, agent } = fixture();
  tasks.add('job', '* * * * *', 'UTC');
  for (let i = 0; i < 2; i++) {
    db.exec('UPDATE tasks SET due=1');
    await tasks.tick();
  }
  expect(agent.create).toHaveBeenCalledTimes(1);
  db.close();
});

test('legacy tasks are imported once without inventing dates or replaying uncertain work', () => {
  const { db, agent, tasks, runs } = fixture();
  const id = tasks.add('old', '* * * * *', 'UTC');
  db.prepare('UPDATE tasks SET status=?').run(State.running);
  runs.recover();
  runs.recover();
  expect(runs.page(id, Number.MAX_SAFE_INTEGER)).toMatchObject([
    { status: State.review, started: 0, scheduledAt: null },
  ]);
  expect(agent.create).not.toHaveBeenCalled();
  db.close();
});
