import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { Cron } from 'croner';

import { isActive, officeKind, onceSchedule, State, type Task } from '../contract';
import { limits } from './execution';
import { atomic, Conflict, type Runs } from './runs';
import { validWorkspacePath } from './workspace';

export function createTasks(db: DatabaseSync, runs: Runs) {
  atomic(db, () => {
    if (!db.prepare('PRAGMA table_info(tasks)').all().some(c => c.name === 'enabled')) {
      db.exec(`ALTER TABLE tasks ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE tasks ADD COLUMN name TEXT;
        ALTER TABLE tasks ADD COLUMN created INTEGER;
        ALTER TABLE tasks ADD COLUMN updated INTEGER;`);
      db.prepare('UPDATE tasks SET created=?,updated=?').run(Date.now(), Date.now());
    }
  });
  const next = (schedule: string, zone: string, at?: number) => {
    if (schedule === onceSchedule && at && Number.isSafeInteger(at) && at > Date.now() && at < 8640000000000000) return at;
    try {
      if (schedule.trim().split(/\s+/).length !== 5 || schedule.length > 100 || !zone) throw new Error();
      const date = new Cron(schedule, { timezone: zone, paused: true }).nextRun();
      if (date) return date.getTime();
    } catch { /* Reject malformed schedules before insertion. */ }
    throw new SyntaxError();
  };

  function add(prompt: string, schedule: string, zone: string, expectedFile?: string | null, readOnly = false, policy?: unknown,
    name?: string, at?: number, enabled = true) {
    const config = limits(policy);
    if (typeof readOnly !== 'boolean' || (readOnly && expectedFile != null)) throw new SyntaxError();
    if (expectedFile != null && (!validWorkspacePath(expectedFile) || officeKind(expectedFile))) throw new SyntaxError();
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000 ||
        typeof schedule !== 'string' || typeof zone !== 'string') throw new SyntaxError();
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 256)) throw new SyntaxError();
    if (typeof enabled !== 'boolean') throw new SyntaxError();
    const id = randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO tasks(id,prompt,schedule,zone,due,status,expectedFile,readOnly,limits,name,created,updated,enabled)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, prompt, schedule, zone, next(schedule, zone, at), State.waiting,
      expectedFile ?? null, Number(readOnly), JSON.stringify(config), name?.trim() ?? null, now, now, Number(enabled));
    return id;
  }
  function edit(input: { id: string; enabled?: boolean; name?: string; prompt?: string; schedule?: string; zone?: string; at?: number }) {
    const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(input.id) as Task | undefined;
    if (!row || isActive(row.status) || row.status === State.review) throw new Conflict();
    if (typeof input.enabled === 'boolean') {
      const due = input.enabled && !row.enabled ? next(row.schedule, row.zone, row.due) : row.due;
      db.prepare('UPDATE tasks SET enabled=?,due=?,updated=? WHERE id=?').run(Number(input.enabled), due, Date.now(), row.id);
    } else {
      const { name, prompt, schedule, zone, at } = input;
      if (typeof name !== 'string' || !name.trim() || name.length > 256 || typeof prompt !== 'string' ||
          !prompt.trim() || prompt.length > 16000 || typeof schedule !== 'string' || typeof zone !== 'string') throw new SyntaxError();
      // Editing a title must not advance an overdue task or overwrite the runtime's delivery and budget policy.
      const same = schedule === row.schedule && zone === row.zone && (schedule !== onceSchedule || at === row.due);
      db.prepare('UPDATE tasks SET name=?,prompt=?,schedule=?,zone=?,due=?,updated=? WHERE id=?')
        .run(name.trim(), prompt, schedule, zone, same ? row.due : next(schedule, zone, at), Date.now(), row.id);
    }
    return row.id;
  }
  async function tick() {
    runs.resume();
    // Claim synchronously before launching. Subsequent ticks may fill free read-only slots.
    const jobs: Promise<void>[] = [];
    while (runs.capacity().available > 0) {
      const run = atomic(db, () => {
        const row = db.prepare(`SELECT * FROM tasks WHERE enabled=1 AND due<=? AND status NOT IN (?,?,?)
          AND (readOnly=1 OR ?=1) ORDER BY due-coalesce(json_extract(limits,'$.priority'),0)*5000,rowid LIMIT 1`)
          .get(Date.now(), State.review, State.running, State.cancelling, Number(runs.capacity().writer));
        if (!row) return;
        if (row.schedule === onceSchedule) db.prepare('UPDATE tasks SET enabled=0 WHERE id=?').run(row.id);
        else db.prepare('UPDATE tasks SET due=? WHERE id=?').run(next(String(row.schedule), String(row.zone)), row.id);
        if (db.prepare('SELECT 1 FROM task_runs WHERE taskId=? AND scheduledAt=?').get(row.id, row.due)) return;
        return runs.claim({ taskId: String(row.id), scheduledAt: Number(row.due), prompt: String(row.prompt) });
      });
      if (!run) break;
      runs.launch(run);
      const job = runs.wait(run.id);
      if (job) jobs.push(job);
    }
    await Promise.all(jobs);
  }
  function manual(taskId: string, key: string) {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw new Conflict();
    const run = atomic(db, () => runs.claim({ taskId, key, prompt: String(task.prompt) }));
    runs.launch(run);
    return run.id;
  }
  function history(params: URLSearchParams) {
    const task = params.get('taskId');
    const from = Number(params.get('from') || 0);
    const until = Number(params.get('until') || Number.MAX_SAFE_INTEGER);
    const offset = Number(params.get('offset') || 0);
    const limit = Number(params.get('limit') || 30);
    if (![from, until, offset, limit].every(Number.isSafeInteger) || offset < 0 || limit < 1 || limit > 500) throw new SyntaxError();
    const states = params.getAll('state');
    const args = [task, task, from, until, states.length, JSON.stringify(states)];
    const where = `WHERE r.taskId IS NOT NULL AND (? IS NULL OR r.taskId=?) AND r.started>=? AND r.started<?
      AND (?=0 OR r.status IN (SELECT value FROM json_each(?)))`;
    const count = db.prepare('SELECT count(*) AS n FROM task_runs r ' + where).get(...args)?.n;
    const rows = db.prepare(`SELECT r.id,r.taskId,r.status,r.session,r.started,r.finished,r.deleted,r.failure,
      coalesce(t.name,substr(r.prompt,1,48)) AS name FROM task_runs r LEFT JOIN tasks t ON t.id=r.taskId
      ${where} ORDER BY r.cursor DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return { count, rows };
  }
  return {
    add, edit, history, tick, manual, list: () => db.prepare(`SELECT t.*,r.id AS latest,r.started,r.finished,r.delivery,coalesce(r.denied,0) AS denied,
      coalesce(r.timeouts,0) AS timeouts FROM tasks t
      LEFT JOIN task_runs r ON r.cursor=(SELECT max(cursor) FROM task_runs WHERE taskId=t.id) ORDER BY due`).all(),
    remove: (id: string) => db.prepare('DELETE FROM tasks WHERE id=? AND status NOT IN (?,?,?)')
      .run(id, State.running, State.cancelling, State.review).changes,
  };
}
