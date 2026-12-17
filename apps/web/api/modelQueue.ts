import type { DatabaseSync } from 'node:sqlite';

import { ModelRole } from '../contract';

type Slot = () => void;
export type Acquire = (role: ModelRole, signal: AbortSignal, priority?: number) => Promise<Slot>;

export function concurrency(value: string | undefined, fallback: number, max: number) {
  const limit = Number(value ?? fallback);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new Error('Invalid concurrency limit');
  return limit;
}

// Each worker owns one account and one active provider. Never hold a parent slot while consulting.
export function modelQueue(limit: number, record: (role: ModelRole, ms: number, cancelled: boolean) => void) {
  let active = 0, children = 0;
  type Waiter = { role: ModelRole; rank: number; grant: () => void };
  const queue: Waiter[] = [];
  function pump() {
    while (active < limit) {
      // A priority step can overtake up to five seconds of arrivals. Older work eventually wins.
      let i = -1;
      for (const [index, item] of queue.entries()) {
        if (item.role === ModelRole.specialist && children >= Math.max(1, limit - 1)) continue;
        if (i < 0 || item.rank < queue[i].rank) i = index;
      }
      if (i < 0) break;
      queue.splice(i, 1)[0].grant();
    }
  }
  const acquire: Acquire = (role, signal, priority = 0) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const start = performance.now();
    const measure = (cancelled: boolean) => {
      try { record(role, Math.round(performance.now() - start), cancelled); }
      catch { console.warn('[ModelQueue] Could not persist wait time'); }
    };
    const abort = () => {
      const index = queue.indexOf(waiter);
      if (index < 0) return;
      queue.splice(index, 1);
      measure(true);
      reject(signal.reason);
      pump();
    };
    const waiter = { role, rank: start - priority * 5000 - Number(limit === 1 && role === ModelRole.main) * 1000, grant() {
      signal.removeEventListener('abort', abort);
      measure(false);
      active++;
      if (role === ModelRole.specialist) children++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        active--;
        if (role === ModelRole.specialist) children--;
        pump();
      });
    } };
    queue.push(waiter);
    signal.addEventListener('abort', abort, { once: true });
    pump();
  });
  return { acquire, status: () => ({ limit, active, queued: queue.length }) };
}

export function workerQueue(db: DatabaseSync, provider: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_slots(
    at INTEGER NOT NULL,provider TEXT NOT NULL,role TEXT NOT NULL,wait INTEGER NOT NULL,cancelled INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS model_slot_time ON model_slots(at)`);
  if (!db.prepare('PRAGMA table_info(model_usage)').all().some(r => r.name === 'provider')) {
    db.exec("ALTER TABLE model_usage ADD COLUMN provider TEXT NOT NULL DEFAULT ''");
  }
  const insert = db.prepare('INSERT INTO model_slots VALUES(?,?,?,?,?)');
  const queue = modelQueue(concurrency(process.env.MODEL_CONCURRENCY, 4, 32), (role, wait, cancelled) => {
    insert.run(Date.now(), provider, role, wait, Number(cancelled));
  });
  return { ...queue, provider };
}
