import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { Cron } from 'croner';

import { officeKind, State } from '../contract';
import { atomic, Conflict, type Runs } from './runs';
import { validWorkspacePath } from './workspace';

export function createTasks(db: DatabaseSync, runs: Runs) {
  const next = (schedule: string, zone: string) => {
    try {
      if (schedule.trim().split(/\s+/).length !== 5 || schedule.length > 100 || !zone) throw new Error();
      const date = new Cron(schedule, { timezone: zone, paused: true }).nextRun();
      if (date) return date.getTime();
    } catch { /* Reject malformed schedules before insertion. */ }
    throw new SyntaxError();
  };

  function add(prompt: string, schedule: string, zone: string, expectedFile?: string | null) {
    if (expectedFile != null && (!validWorkspacePath(expectedFile) || officeKind(expectedFile))) throw new SyntaxError();
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000 ||
        typeof schedule !== 'string' || typeof zone !== 'string') throw new SyntaxError();
    const id = randomUUID();
    db.prepare('INSERT INTO tasks(id,prompt,schedule,zone,due,status,expectedFile) VALUES(?,?,?,?,?,?,?)').run(id, prompt, schedule, zone,
      next(schedule, zone), State.waiting, expectedFile ?? null);
    return id;
  }
  async function tick() {
    runs.resume();
    const run = atomic(db, () => {
      if (db.prepare('SELECT 1 FROM task_runs WHERE taskId IS NOT NULL AND status IN (?,?) AND answer IS NULL')
        .get(State.running, State.cancelling)) return;
      const row = db.prepare('SELECT * FROM tasks WHERE due<=? AND status NOT IN (?,?) ORDER BY due LIMIT 1')
        .get(Date.now(), State.review, State.running);
      if (!row) return;
      const due = next(String(row.schedule), String(row.zone));
      db.prepare('UPDATE tasks SET due=? WHERE id=?').run(due, row.id);
      if (db.prepare('SELECT 1 FROM task_runs WHERE taskId=? AND scheduledAt=?').get(row.id, row.due)) return;
      return runs.claim({ taskId: String(row.id), scheduledAt: Number(row.due), prompt: String(row.prompt) });
    });
    if (run) {
      runs.launch(run);
      await runs.wait(run.id);
    }
  }
  function manual(taskId: string, key: string) {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw new Conflict();
    const run = atomic(db, () => runs.claim({ taskId, key, prompt: String(task.prompt) }));
    runs.launch(run);
    return run.id;
  }
  return {
    add, tick, manual, list: () => db.prepare(`SELECT t.*,r.delivery,coalesce(r.denied,0) AS denied,
      coalesce(r.timeouts,0) AS timeouts FROM tasks t
      LEFT JOIN task_runs r ON r.cursor=(SELECT max(cursor) FROM task_runs WHERE taskId=t.id) ORDER BY due`).all(),
    remove: (id: string) => db.prepare('DELETE FROM tasks WHERE id=? AND status<>?').run(id, State.running).changes,
  };
}
