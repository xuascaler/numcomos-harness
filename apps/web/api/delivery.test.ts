import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { Decision, Delivery, Progress, State } from '../contract';
import type { Agent } from './agent';
import { Alert, conditions } from './alerts';
import { sampler } from './metrics';
import { createRuns } from './runs';
import { createTasks } from './tasks';
import { Tool } from './workspace';

const name = 'reports/日报.txt';
test('each scheduled run needs its own verified output even if the model answered', async () => {
  vi.useFakeTimers();
  vi.stubEnv('SCHEDULED_AUTO_APPROVE', '');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE turns(session,prompt,answer);CREATE TABLE native_sessions(session PRIMARY KEY,native)');
    let calls = 0;
    const run: Agent['run'] = async function* (_, prompt, _signal, _key, dispatch, accepted, observe,
      _context, _model, _meter, authorize) {
      dispatch();
      accepted();
      calls++;
      expect(prompt).toContain(name);
      const answer = authorize!(Tool.write, { content: 'private' });
      const [request] = runs.approvals.list();
      if (calls === 3) vi.advanceTimersByTime(60000);
      else runs.approvals.decide(request.id, request.runId, Decision.deny);
      expect(await answer).toBe(false);
      if (calls === 1 || calls === 4) {
        if (await approveWrite()) observe(Tool.write, { name, content: '报告' });
      }
      if (calls === 4) db.prepare("UPDATE run_files SET digest='incorrect' WHERE runId=?").run(request.runId);
      if (calls === 5) throw new Error();
      yield 'reply';

      async function approveWrite() {
        const write = authorize!(Tool.write, { name });
        const [item] = runs.approvals.list();
        runs.approvals.decide(item.id, item.runId, Decision.allow);
        return write;
      }
    };
    const runs = createRuns(db, { ready: () => true, create: async () => 'native', snapshot: { version: 'test', tools: [] },
      cancel: async () => ({ accepted: true }), run }, 'model');
    const tasks = createTasks(db, runs);
    for (const path of ['../x', '/a', 'a//b', 'a.docx', '.secret']) {
      expect(() => tasks.add('report', '* * * * *', 'UTC', path)).toThrow(SyntaxError);
    }
    const id = tasks.add('report', '* * * * *', 'UTC', name);
    const tick = async (due: number) => {
      db.prepare('UPDATE tasks SET due=?').run(due);
      await tasks.tick();
      return runs.page(id, Number.MAX_SAFE_INTEGER)[0];
    };
    const first = await tick(1);
    expect(first).toMatchObject({ delivery: Delivery.delivered, denied: 1 });
    const second = await tick(2);
    expect(second).toMatchObject({ status: State.done, delivery: Delivery.missing, denied: 1 });
    expect(tasks.list()[0].result).toBe(first.session);
    const events = runs.events(String(second.id), 0).filter(e => e.kind === Progress.approval);
    expect(JSON.stringify(events)).not.toContain('private');
    const [pending, denied] = events.map(e => JSON.parse(e.text));
    expect(pending.approvalId).toBeTruthy();
    expect(denied.approvalId).toBe(pending.approvalId);
    expect(await tick(3)).toMatchObject({ delivery: Delivery.missing, timeouts: 1 });
    expect(await tick(4)).toMatchObject({ delivery: Delivery.missing });
    expect(await tick(5)).toMatchObject({ delivery: Delivery.review, status: State.review });
    await tick(6);
    expect(calls).toBe(5);
    const metrics = sampler(db, '.')('model', [], 0);
    expect(metrics).toMatchObject({ delivered: 1, missing: 3, denied: 4, timeouts: 1 });
    metrics.workspace = { used: 95, limit: 100 };
    expect(conditions({ metrics, enabled: true, sleeping: false, owner: 'demo', checked: String(Date.now()) },
      Date.now())).toEqual(expect.arrayContaining([Alert.missing, Alert.denied, Alert.timeouts, Alert.workspace]));
  } finally { db.close(); vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test('legacy runs stay unconfigured across repeated upgrades', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRuns(db, undefined, 'model');
    db.exec(`ALTER TABLE tasks DROP COLUMN expectedFile;
      ALTER TABLE task_runs DROP COLUMN delivery;
      ALTER TABLE task_runs DROP COLUMN denied;
      ALTER TABLE task_runs DROP COLUMN timeouts;
      INSERT INTO task_runs(id,session,requestId,prompt,snapshot,started,status)
        VALUES('old','s','key','test','{}',1,'${State.done}')`);
    createRuns(db, undefined, 'model');
    expect(createRuns(db, undefined, 'model').get('old')).toMatchObject({
      delivery: Delivery.unconfigured, denied: 0, timeouts: 0,
    });
  } finally { db.close(); }
});
