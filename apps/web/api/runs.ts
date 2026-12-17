import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { Decision, Delivery, Failure, isActive, type OfficeEvidence, Phase, Progress, type Run, type Specialist, State } from '../contract';
import { type Agent, TurnCancelled, TurnFailed } from './agent';
import { approvalQueue, consult, transcript } from './collaboration';
import { runBudget, taskModels, turnPermit } from './execution';
import { guidanceJournal } from './guidance';
import { historyStorage } from './historyStorage';
import { concurrency, workerQueue } from './modelQueue';
import { Tool } from './workspace';

export class Conflict extends Error {}

export function atomic<T>(db: DatabaseSync, operation: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

type Runtime = Pick<Agent, 'create' | 'run' | 'ready' | 'cancel' | 'snapshot'> & Partial<Pick<Agent, 'instructions' | 'remove' | 'models'>>;
type Entry = Run & { checkpoint?: string | null; dispatched: number; answer: string | null };
type Input = { evidence?: OfficeEvidence; team?: Specialist[]; prompt: string; taskId?: string; session?: string; key?: string; scheduledAt?: number };

export function createRuns(db: DatabaseSync, agent: Runtime | undefined, model: string, provider = '') {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_branches(session TEXT PRIMARY KEY, parent TEXT NOT NULL, turn INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS model_usage (
      runId TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_time ON model_usage(at);
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, prompt TEXT NOT NULL, schedule TEXT NOT NULL, zone TEXT NOT NULL,
      due INTEGER NOT NULL, status TEXT NOT NULL, result TEXT
    );
    CREATE TABLE IF NOT EXISTS task_runs (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, taskId TEXT, session TEXT NOT NULL,
      requestId TEXT UNIQUE NOT NULL, native TEXT, prompt TEXT NOT NULL, snapshot TEXT NOT NULL,
      scheduledAt INTEGER, started INTEGER NOT NULL, finished INTEGER, status TEXT NOT NULL,
      failure TEXT, dispatched INTEGER DEFAULT 0, answer TEXT, deleted INTEGER DEFAULT 0,
      dedup TEXT UNIQUE, UNIQUE(taskId,scheduledAt)
    );
    CREATE INDEX IF NOT EXISTS task_history ON task_runs(taskId,cursor);
    CREATE INDEX IF NOT EXISTS session_history ON task_runs(session,status);
    CREATE INDEX IF NOT EXISTS active_runs ON task_runs(status);
    CREATE TABLE IF NOT EXISTS run_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES task_runs(id),
      at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS event_cursor ON run_events(runId,seq);
    CREATE TABLE IF NOT EXISTS run_files (
      id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES task_runs(id), name TEXT NOT NULL,
      content TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS run_file_index ON run_files(runId);
  `);
  const columns = db.prepare('PRAGMA table_info(task_runs)').all().map(row => row.name);
  atomic(db, () => {
    if (!db.prepare('PRAGMA table_info(tasks)').all().some(row => row.name === 'expectedFile')) {
      db.exec('ALTER TABLE tasks ADD COLUMN expectedFile TEXT');
    }
    if (!db.prepare('PRAGMA table_info(tasks)').all().some(row => row.name === 'readOnly')) {
      db.exec('ALTER TABLE tasks ADD COLUMN readOnly INTEGER NOT NULL DEFAULT 0');
    }
    if (!db.prepare('PRAGMA table_info(tasks)').all().some(row => row.name === 'limits')) {
      db.exec("ALTER TABLE tasks ADD COLUMN limits TEXT NOT NULL DEFAULT '{}'");
    }
    if (!columns.includes('meteredTokens')) db.exec('ALTER TABLE task_runs ADD COLUMN meteredTokens INTEGER NOT NULL DEFAULT 0');
    if (!columns.includes('meteredUsd')) db.exec('ALTER TABLE task_runs ADD COLUMN meteredUsd REAL');
    if (!columns.includes('phase')) db.exec('ALTER TABLE task_runs ADD COLUMN phase TEXT');
    if (!columns.includes('checkpoint')) db.exec('ALTER TABLE task_runs ADD COLUMN checkpoint TEXT');
    if (!columns.includes('delivery')) db.exec(`ALTER TABLE task_runs ADD COLUMN delivery TEXT NOT NULL DEFAULT '${Delivery.unconfigured}'`);
    if (!columns.includes('denied')) db.exec('ALTER TABLE task_runs ADD COLUMN denied INTEGER NOT NULL DEFAULT 0');
    if (!columns.includes('timeouts')) db.exec('ALTER TABLE task_runs ADD COLUMN timeouts INTEGER NOT NULL DEFAULT 0');
  });
  const storage = historyStorage(db);
  const budget = runBudget();
  const routing = taskModels(agent?.models ?? [model]);
  const quota = workerQueue(db, provider);
  const taskLimit = concurrency(process.env.TASK_CONCURRENCY, 3, 8);
  const jobs = new Map<string, Promise<void>>();
  const controllers = new Map<string, AbortController>();
  const get = (id: string) => db.prepare('SELECT * FROM task_runs WHERE id=?').get(id) as Entry | undefined;
  const event = (id: string, kind: string, text = '') =>
    db.prepare('INSERT INTO run_events(runId,at,kind,text) VALUES(?,?,?,?)').run(id, Date.now(), kind, text);
  const guidance = guidanceJournal(db, event);
  const approvals = approvalQueue((id, tool, decision, approvalId) => atomic(db, () => {
    event(id, Progress.approval, JSON.stringify({ approvalId, tool, decision }));
    if (decision === Decision.deny || decision === Decision.timeout) {
      db.prepare('UPDATE task_runs SET denied=denied+?,timeouts=timeouts+? WHERE id=?')
        .run(Number(decision === Decision.deny), Number(decision === Decision.timeout), id);
    }
  }));
  const consulting = new Set<string>();
  const auto = new Set((process.env.SCHEDULED_AUTO_APPROVE ?? '').split(',').map(s => s.trim()).filter(Boolean));
  const policy = (scheduledAt?: number | null) => scheduledAt != null && auto.size ? [...auto].sort() : undefined;
  const blocked = (session: string) => !!db.prepare(
    'SELECT 1 FROM task_runs WHERE session=? AND status IN (?,?,?)'
  ).get(session, State.running, State.cancelling, State.review);

  function capacity() {
    const slots = db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE coalesce(json_extract(snapshot,'$.readOnly'),0)=0) AS writers
      FROM task_runs WHERE taskId IS NOT NULL AND status IN (?,?)`).get(State.running, State.cancelling)!;
    return { available: Math.min(taskLimit - Number(slots.total), 8 - jobs.size), writer: !slots.writers };
  }

  // Called inside the same transaction as the schedule advance.
  function claim(input: Input) {
    const { prompt, taskId, scheduledAt, key } = input;
    const dedup = key && JSON.stringify([taskId ?? null, key]);
    if (dedup) {
      const old = db.prepare('SELECT * FROM task_runs WHERE dedup=?').get(dedup) as Entry | undefined;
      if (old) {
        if (old.deleted || old.prompt !== prompt || (input.session && input.session !== old.session) ||
          JSON.stringify(JSON.parse(old.snapshot).evidence) !== JSON.stringify(input.evidence) ||
          JSON.stringify(JSON.parse(old.snapshot).team ?? []) !== JSON.stringify(input.team ?? [])) throw new Conflict();
        return old;
      }
    }
    const session = input.session ?? randomUUID();
    if ((agent && !agent.ready()) || blocked(session) || jobs.size >= 8) throw new Conflict();
    const task = taskId ? db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) : undefined;
    if (taskId && (!task || isActive(task.status as Run['status']) || task.status === State.review)) throw new Conflict();
    if (task) {
      const next = capacity();
      if (next.available <= 0 || (!task.readOnly && !next.writer)) throw new Conflict();
    }
    const id = randomUUID();
    const selected = (input.evidence ? routing.office : task ? routing.scheduled : input.team?.length ? routing.team : undefined) ?? model;
    const policyLimits = task && task.limits !== '{}' ? JSON.parse(String(task.limits)) : undefined;
    const snapshot = JSON.stringify({ model: selected, limits: policyLimits, ...agent?.snapshot, team: input.team?.length ? input.team : undefined,
      auto: task?.readOnly ? undefined : policy(scheduledAt), schedule: task?.schedule, zone: task?.zone, expectedFile: task?.expectedFile ?? undefined,
      readOnly: task?.readOnly || input.evidence ? true : undefined, evidence: input.evidence });
    db.prepare(`INSERT INTO task_runs(id,taskId,session,requestId,prompt,snapshot,scheduledAt,started,status,dedup,delivery)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, taskId ?? null, session, randomUUID(), prompt, snapshot,
      scheduledAt ?? null, Date.now(), State.running, dedup ?? null, task?.expectedFile ? Delivery.pending : Delivery.unconfigured);
    if (taskId) db.prepare('UPDATE tasks SET status=? WHERE id=?').run(State.running, taskId);
    event(id, State.running);
    return get(id)!;
  }

  function verifyDelivery(run: Run, status: Run['status']) {
    if (run.delivery !== Delivery.pending) return run.delivery;
    if (status === State.review) return Delivery.review;
    const { expectedFile } = JSON.parse(run.snapshot);
    const file = storage.file(run.id, undefined, expectedFile);
    const verified = !!file;
    const delivery = verified ? Delivery.delivered : Delivery.missing;
    event(run.id, Progress.delivery, JSON.stringify({ delivery, expectedFile, fileId: verified ? file.id : undefined }));
    return delivery;
  }

  function finish(run: Run, status: Run['status'], failure: Failure | null = null) {
    guidance.finish(run.id);
    const delivery = verifyDelivery(run, status);
    db.prepare('UPDATE task_runs SET finished=?,status=?,failure=?,delivery=?,answer=NULL,phase=NULL,checkpoint=NULL WHERE id=?')
      .run(Date.now(), status, failure, delivery, run.id);
    if (run.taskId) db.prepare('UPDATE tasks SET status=?,result=COALESCE(?,result) WHERE id=?')
      .run(status, status === State.done && delivery !== Delivery.missing ? run.session : null, run.taskId);
    event(run.id, status);
  }

  function commit(run: Entry) {
    atomic(db, () => {
      if (!run.answer || !run.native || get(run.id)?.status !== State.running) throw new Conflict();
      db.prepare('INSERT OR IGNORE INTO native_sessions VALUES(?,?)').run(run.session, run.native);
      const prompt = JSON.parse(run.snapshot).evidence ? JSON.parse(run.prompt).instruction : guidance.prompt(run.id, run.prompt);
      db.prepare('INSERT INTO turns(session,prompt,answer) VALUES(?,?,?)').run(run.session, prompt, run.answer);
      finish(run, State.done);
    });
  }

  async function execute(run: Entry, controller: AbortController) {
    const { id, session, prompt, requestId } = run;
    const snapshot = JSON.parse(run.snapshot);
    const cost = budget(snapshot.model, snapshot.limits, run.meteredTokens, run.meteredUsd);
    const remainingMs = cost.seconds * 1000 - Math.max(0, Date.now() - run.started);
    const stopBudget = new AbortController();
    const signal = AbortSignal.any([controller.signal, stopBudget.signal, remainingMs > 0 ? AbortSignal.timeout(remainingMs) : AbortSignal.abort()]);
    let last: Phase | undefined;
    const phase = (value: Phase) => {
      if (value === last) return;
      last = value;
      db.prepare('UPDATE task_runs SET phase=? WHERE id=? AND status=?').run(value, id, State.running);
    };
    const permit = turnPermit(quota.acquire, signal, snapshot.limits?.priority ?? (run.scheduledAt === null ? 1 : 0), phase);
    let answer = '', buffer = '', flushed = Date.now();
    const flush = () => {
      if (buffer) event(id, Progress.text, buffer);
      buffer = '';
      flushed = Date.now();
    };
    try {
      if (!agent?.ready()) throw new Error();
      signal.throwIfAborted();
      if (!cost.allowed) { stopBudget.abort(); throw new Error('Run budget unavailable'); }
      phase(Phase.queue);
      const instructions = agent.instructions;
      const existing = db.prepare('SELECT native FROM native_sessions WHERE session=?').get(session);
      const native = existing ? String(existing.native) : await agent.create();
      signal.throwIfAborted();
      db.prepare('UPDATE task_runs SET native=? WHERE id=?').run(native, id);
      const dispatch = () => atomic(db, () => {
        signal.throwIfAborted();
        if (!db.prepare('UPDATE task_runs SET dispatched=1 WHERE id=? AND dispatched=0 AND status=?')
          .run(id, State.running).changes) throw new Conflict();
        event(id, Progress.dispatch);
      });
      const meter = (input: number, output: number) => {
        const allowed = cost.charge(input, output);
        atomic(db, () => {
          db.prepare('INSERT INTO model_usage(runId,at,model,input,output,provider) VALUES(?,?,?,?,?,?)')
            .run(id, Date.now(), snapshot.model, input, output, quota.provider);
          db.prepare('UPDATE task_runs SET meteredTokens=meteredTokens+?,meteredUsd=? WHERE id=?')
            .run(input + output, cost.amount, id);
        });
        if (!allowed) stopBudget.abort();
      };
      const team: Specialist[] = snapshot.team ?? [];
      const branch = !existing && db.prepare('SELECT 1 FROM turns WHERE session=? LIMIT 1').get(session);
      const prior = branch || team.length ? transcript(db, session) : '';
      let notes = run.checkpoint ?? '';
      if (team.length && !notes) {
        phase(Phase.team);
        dispatch();
        consulting.add(id);
        notes = await consult(agent, team, prior + prompt, signal, snapshot.model, meter, (role, status, text) =>
          event(id, Progress.specialist, JSON.stringify({ role, status, text })), quota.acquire);
        signal.throwIfAborted();
        // Specialists have completed, but the main turn has not been dispatched yet.
        db.prepare('UPDATE task_runs SET checkpoint=?,dispatched=0 WHERE id=? AND status=?').run(notes, id, State.running);
      }
      await permit.resume();
      phase(Phase.model);
      signal.throwIfAborted();
      consulting.delete(id);
      const required = snapshot.expectedFile ? `\nRequired output: write the result to workspace file "${snapshot.expectedFile}" using ${Tool.write}.` : '';
      const question = branch || notes ? (branch ? prior : '') + notes + '\nCurrent user request:\n' + prompt : prompt;
      const stream = agent.run(native, question + required, signal, requestId, dispatch, () => event(id, Progress.accepted),
        (tool, file) => {
          phase(Phase.tool);
          if (!file) return event(id, Progress.tool, tool);
          atomic(db, () => {
            const fileId = randomUUID();
            const size = Buffer.byteLength(file.content);
            const digest = createHash('sha256').update(file.content).digest('hex');
            storage.save(fileId, id, file.name, file.content, digest, size);
            event(id, Progress.artifact, JSON.stringify({ fileId, name: file.name, size, digest }));
          });
        }, snapshot.evidence ? '' : instructions, snapshot.model, meter, async (tool, args) => {
          if (snapshot.evidence || signal.aborted || get(id)?.status !== State.running) return false;
          if (tool === Tool.read || tool === Tool.list) return true;
          if (snapshot.readOnly) return false;
          if (run.taskId && run.scheduledAt !== null && auto.has(tool)) return true;
          return permit.approval(() => approvals.ask(run, signal, tool, args));
        }, !!snapshot.readOnly, {
          preview: !!snapshot.evidence,
          steering: !snapshot.evidence && run.scheduledAt == null ? guidance.channel(id, () => get(id)?.status === State.running) : undefined,
          toolFinished: () => { if (last === Phase.tool) phase(Phase.model); },
        });
      for await (const text of stream) {
        signal.throwIfAborted();
        phase(Phase.model);
        answer += text;
        if (answer.length > (snapshot.evidence ? 32767 : 128000)) throw new RangeError();
        buffer += text;
        if (buffer.length >= 2048 || Date.now() - flushed >= 150 || answer === text) flush();
      }
      signal.throwIfAborted();
      if (!answer) throw new TurnFailed();
      flush();
      phase(Phase.save);
      // A complete DSH answer can be committed again after a crash without sending the prompt again.
      db.prepare('UPDATE task_runs SET answer=?,status=? WHERE id=?').run(answer, State.running, id);
      commit(get(id)!);
    } catch (error) {
      const current = get(id)!;
      if (current.answer) {
        db.prepare('UPDATE task_runs SET failure=? WHERE id=?').run(Failure.storage, id);
        return;
      }
      const cancelled = !stopBudget.signal.aborted && (error instanceof TurnCancelled ||
        ((!current.dispatched || consulting.has(id)) && controller.signal.aborted));
      const certain = !current.dispatched || error instanceof TurnFailed;
      const reason = stopBudget.signal.aborted ? Failure.budget : current.status === State.cancelling ? Failure.cancellation :
        signal.aborted ? Failure.timeout : certain ? Failure.execution : Failure.uncertain;
      atomic(db, () => {
        flush();
        finish(current, cancelled ? State.cancelled : certain ? State.failed : State.review, cancelled ? null : reason);
      });
    } finally { permit.close(); }
  }

  function launch(run: Entry) {
    if (run.status !== State.running || run.dispatched || run.answer || jobs.has(run.id)) return;
    const controller = new AbortController();
    controllers.set(run.id, controller);
    const job = execute(run, controller).catch(() => console.error('[Web] Run persistence failed', run.id))
      .finally(() => { approvals.cancel(run.id); consulting.delete(run.id); jobs.delete(run.id); controllers.delete(run.id); });
    jobs.set(run.id, job);
  }

  function recover() {
    // Single writer: do this once at boot, before accepting work.
    atomic(db, () => {
      for (const task of db.prepare(`SELECT * FROM tasks WHERE status<>? AND NOT EXISTS
        (SELECT 1 FROM task_runs WHERE taskId=tasks.id)`).all(State.waiting)) {
        const pending = task.status === State.running;
        const id = randomUUID();
        const result = task.result && db.prepare('SELECT 1 FROM turns WHERE session=?').get(task.result);
        db.prepare(`INSERT INTO task_runs(id,taskId,session,requestId,prompt,snapshot,started,status,failure,deleted)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, task.id, result ? task.result : randomUUID(), randomUUID(),
          task.prompt, '{}', 0, pending ? State.review : task.status, Failure.legacy, result ? 0 : 1);
        if (pending) db.prepare('UPDATE tasks SET status=? WHERE id=?').run(State.review, task.id);
      }
      const rows = db.prepare('SELECT * FROM task_runs WHERE status IN (?,?)')
        .all(State.running, State.cancelling) as Entry[];
      for (const row of rows) {
        if (row.answer) continue;
        if (row.dispatched) finish(row, State.review, Failure.restart);
        else if (row.status === State.cancelling) finish(row, State.cancelled);
        else {
          const { team, schedule, zone, expectedFile, readOnly, evidence, limits } = JSON.parse(row.snapshot);
          const selected = (evidence ? routing.office : row.taskId ? routing.scheduled : team?.length ? routing.team : undefined) ?? model;
          if (row.snapshot !== JSON.stringify({ model: selected, limits, ...agent?.snapshot, team,
            auto: readOnly ? undefined : policy(row.scheduledAt), schedule, zone, expectedFile, readOnly, evidence })) {
            finish(row, State.review, Failure.restart);
          }
        }
      }
    });
  }

  function resume() {
    for (const row of db.prepare('SELECT * FROM task_runs WHERE status=?').all(State.running) as Entry[]) {
      if (jobs.has(row.id)) continue;
      if (row.answer) {
        try { commit(row); } catch { console.error('[Web] Result pending commit', row.id); }
      } else if (!row.dispatched && agent?.ready()) launch(row);
    }
  }

  function guide(id: string, key: string, text: unknown) {
    const run = get(id);
    const allowed = !!run && !run.deleted && !run.answer && run.status === State.running && run.scheduledAt == null &&
      jobs.has(id) && !JSON.parse(run.snapshot).evidence && !approvals.list().some(item => item.runId === id);
    const item = guidance.receive(id, key, text, allowed);
    if (!item) throw new Conflict();
    return item;
  }

  function cancel(run: Entry) {
    if (run.status !== State.running || run.answer) throw new Conflict();
    atomic(db, () => {
      db.prepare('UPDATE task_runs SET status=? WHERE id=?').run(State.cancelling, run.id);
      event(run.id, State.cancelling);
    });
    approvals.cancel(run.id);
    const controller = controllers.get(run.id);
    if (controller && consulting.has(run.id)) {
      controller.abort();
      return;
    }
    if (!controller) {
      atomic(db, () => finish(run, run.dispatched ? State.review : State.cancelled));
    } else if (!run.dispatched || !run.native) controller.abort();
    else {
      // A cancel receipt alone does not prove the turn stopped. Wait for turn/end.
      void agent?.cancel(run.native).catch(() => undefined);
      setTimeout(() => controller.abort(), 10000).unref();
    }
  }

  function acknowledge(run: Entry) {
    if (run.status !== State.review) throw new Conflict();
    atomic(db, () => finish(run, State.archived, run.failure));
  }

  function page(taskId: string | null, cursor: number) {
    return db.prepare(`SELECT cursor,id,taskId,session,requestId,native,prompt,snapshot,scheduledAt,started,
      finished,status,phase,meteredTokens,meteredUsd,failure,deleted,delivery,denied,timeouts FROM task_runs WHERE cursor<? AND (? IS NULL OR taskId=?)
      ORDER BY cursor DESC LIMIT 30`).all(cursor, taskId, taskId);
  }

  function events(id: string, after: number) {
    return storage.events(id, after);
  }

  function erase(session: string) {
    atomic(db, () => {
      db.prepare('DELETE FROM session_branches WHERE session=?').run(session);
      db.prepare('DELETE FROM native_sessions WHERE session=?').run(session);
      db.prepare('DELETE FROM turns WHERE session=?').run(session);
      db.prepare('UPDATE tasks SET result=NULL WHERE result=?').run(session);
      db.prepare('DELETE FROM run_events WHERE runId IN (SELECT id FROM task_runs WHERE session=?)').run(session);
      db.prepare('DELETE FROM run_files WHERE runId IN (SELECT id FROM task_runs WHERE session=?)').run(session);
      db.prepare("UPDATE task_runs SET deleted=1,prompt='',native=NULL,snapshot=json_remove(snapshot,'$.evidence') WHERE session=?").run(session);
    });
  }

  return { file: storage.file, compact: (now = Date.now()) => atomic(db, () => storage.compact(now)),
    quota, capacity, approvals, guide, selectModel: (id: string) => { model = id; }, claim, launch, recover, resume, blocked, cancel, acknowledge, page, events, get, erase,
    wait: (id: string) => jobs.get(id), drain: () => Promise.all([...jobs.values()]) };
}
export type Runs = ReturnType<typeof createRuns>;
