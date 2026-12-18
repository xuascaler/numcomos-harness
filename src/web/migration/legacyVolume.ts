import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';

import Database from 'better-sqlite3';

import { Extension, onceSchedule, State } from '../../../apps/web/contract';
import { LobsterScheduler } from '../../main/scheduledTask/lobsterScheduler';
import { DeliveryMode, PayloadKind, ScheduleKind, SessionTarget, TaskStatus, WakeMode } from '../../scheduledTask/constants';
import { AgentId } from '../../shared/agent/constants';
import { ManagedWeb as M } from '../../shared/localWeb/managed';
import { AgentRole } from '../agent/constants';
import { insertWebSession, SessionStore } from '../agent/store';
import { prepareSubagentTables } from '../workspaces/delegation';

export const ImportMode = { Plan: 'plan', Apply: 'apply', Verify: 'verify' } as const;
type Mode = typeof ImportMode[keyof typeof ImportMode];
type Db = Database.Database;
type Task = { id: string; name: string | null; prompt: string; schedule: string; zone: string; due: number;
  enabled: number; created: number; updated: number; readOnly: number; expectedFile: string | null; limits: string };
type Run = { id: string; taskId: string; session: string; started: number; finished: number | null; status: string; failure: string | null };
type Pin = { name: string; version: string; digest: string; content: string; kind: string; enabled: number };
const project = '/data/workspace';
const sourceName = 'web.sqlite';
const extensionsName = 'extensions.sqlite';
const workspace = 'workspace';
const local = 'local-web';
const stamp = (ms: number) => new Date(ms).toISOString();
const has = (db: Db, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

function fileHash(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected link or non-regular file in migration');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) return hash.digest('hex');
      hash.update(buffer.subarray(0, size));
    }
  } finally { closeSync(fd); }
}

// The source is a stopped, read-only snapshot. Never follow a workspace link or
// merge files into an existing user volume, even on resuming a failed copy.
function tree(root: string, output?: string) {
  const hash = createHash('sha256');
  let files = 0;
  function walk(path: string) {
    const dir = join(root, path);
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid migration directory');
    if (output) mkdirSync(join(output, path), { mode: 0o700 });
    for (const name of readdirSync(dir).sort()) {
      const child = path ? path + '/' + name : name;
      hash.update(JSON.stringify(child));
      const file = join(root, child);
      if (lstatSync(file).isDirectory()) walk(child);
      else {
        hash.update(fileHash(file));
        if (output) copyFileSync(file, join(output, child), constants.COPYFILE_EXCL);
        files++;
      }
    }
  }
  walk('');
  return { files, digest: hash.digest('hex') };
}

function database<T>(path: string, read: (db: Db) => T) {
  if (['-wal', '-journal'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false })?.size)) {
    throw new Error('Checkpoint and stop SQLite before copying the source volume');
  }
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Invalid database');
    return read(db);
  } finally { db.close(); }
}

function history(source: Db, data: string) {
  const store = new SessionStore(project, { agentId: AgentId.Main, dataDir: data });
  try {
    prepareSubagentTables(store);
    const sessions = source.prepare(`SELECT t.session AS id,coalesce(d.label,s.title) AS title,d.pin,d.updated
      FROM turns t JOIN session_index s USING(session) JOIN session_display d USING(session)
      GROUP BY t.session ORDER BY max(t.seq)`);
    const turns = source.prepare('SELECT seq,prompt,answer FROM turns WHERE session=? ORDER BY seq');
    const tasks = has(source, 'task_runs') ? source.prepare(
      'SELECT taskId FROM task_runs WHERE session=? AND taskId IS NOT NULL AND deleted=0 ORDER BY cursor DESC LIMIT 1') : null;
    const bind = store.db.prepare('UPDATE sessions SET pinned=?,pinOrder=?,scheduled=?,scheduledTaskId=? WHERE id=?');
    const latest = new Map<string, string>();
    const db = store.db;
    db.transaction(() => {
      for (const row of sessions.iterate() as Iterable<{ id: string; title: string; pin: number | null; updated: number }>) {
        const taskId = (tasks?.get(row.id) as { taskId: string } | undefined)?.taskId;
        insertWebSession(db, { id: row.id, agentId: AgentId.Main, title: row.title, cwd: project,
          permissionPreset: store.defaultPreset, updatedAt: row.updated });
        bind.run(Number(row.pin !== null), row.pin, Number(!!taskId), null, row.id);
        if (taskId) latest.set(taskId, row.id);
        for (const turn of turns.iterate(row.id) as Iterable<{ seq: number; prompt: string; answer: string }>) {
          store.addMessage(row.id, { type: AgentRole.User, content: turn.prompt }, row.updated);
          store.addMessage(row.id, { type: AgentRole.Assistant, content: turn.answer }, row.updated);
        }
      }
      for (const [taskId, session] of latest) {
        db.prepare('UPDATE sessions SET scheduledTaskId=? WHERE id=?').run(taskId, session);
      }
      if (has(source, 'session_branches')) {
        const edge = db.prepare(`INSERT INTO web_advanced_sessions(id,parentSessionId,forkedAt,forkedFromMessageId)
          SELECT ?,?,createdAt,(SELECT id FROM messages WHERE sessionId=? ORDER BY rowid LIMIT 1 OFFSET ?)
          FROM sessions WHERE id=?`);
        for (const branch of source.prepare('SELECT * FROM session_branches').iterate() as Iterable<{ session: string; parent: string; turn: number }>) {
          edge.run(branch.session, branch.parent, branch.parent, branch.turn * 2 - 1, branch.session);
        }
      }
      const before = source.prepare('SELECT count(*) FROM turns').pluck().get();
      const after = db.prepare('SELECT count(*) FROM messages').pluck().get();
      if (Number(before) * 2 !== after || (db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Incomplete history migration');
    })();
  } finally { store.close(); }
}

function schedules(source: Db, data: string) {
  const db = new Database(join(data, 'tasks.sqlite'));
  try {
    const scheduler = new LobsterScheduler({ db });
    const jobs = has(source, 'tasks') ? source.prepare('SELECT * FROM tasks').all() as Task[] : [];
    // Never start the scheduler during import. A legacy limit or read-only
    // constraint must be reviewed before enabling a task on a new engine.
    const imported = scheduler.importLegacyJobs(jobs.map(job => ({
      id: job.id, createdAt: stamp(job.created), updatedAt: stamp(job.updated),
      input: { name: job.name || job.prompt.slice(0, 80), description: '', enabled: false,
        agentId: AgentId.Main, sessionTarget: SessionTarget.Isolated, wakeMode: WakeMode.Now,
        delivery: { mode: DeliveryMode.None },
        payload: { kind: PayloadKind.AgentTurn, message: job.prompt, workingDirectory: project },
        schedule: job.schedule === onceSchedule ? { kind: ScheduleKind.At, at: stamp(job.due) }
          : { kind: ScheduleKind.Cron, expr: job.schedule, tz: job.zone } },
    })));
    if (imported !== jobs.length) throw new Error('Incomplete task migration');
    const rows = has(source, 'task_runs') ? source.prepare(`SELECT r.* FROM task_runs r JOIN tasks t ON t.id=r.taskId
      WHERE r.deleted=0 ORDER BY r.cursor`).all() as Run[] : [];
    const runs = scheduler.importLegacyRuns(rows.map(run => ({
      id: run.id, taskId: run.taskId, sessionId: hasSession(source, run.session) ? run.session : null,
      startedAt: stamp(run.started), finishedAt: run.finished ? stamp(run.finished) : null,
      status: run.status === State.done ? TaskStatus.Success : run.status === State.failed ? TaskStatus.Error : TaskStatus.Stopped,
      error: run.failure ?? (run.status === State.done ? null : run.status),
    })));
    if (runs !== rows.length) throw new Error('Incomplete run history migration');
    return { runs, tasks: jobs.map(({ id, enabled, readOnly, expectedFile, limits }) =>
      ({ id, previouslyEnabled: !!enabled, readOnly: !!readOnly, expectedFile, limits })) };
  } finally { db.close(); }
}

function hasSession(source: Db, session: string) {
  return !!source.prepare('SELECT 1 FROM turns WHERE session=? LIMIT 1').get(session);
}

function personalSkills(source: string, home: string) {
  if (!existsSync(source)) return [];
  const pins = database(source, db => db.prepare('SELECT * FROM pins').all() as Pin[]);
  const root = join(home, 'skills');
  mkdirSync(root);
  const db = new Database(join(root, '.skills.sqlite'));
  try {
    db.exec('CREATE TABLE skills(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, connected INTEGER NOT NULL)');
    for (const pin of pins) {
      if (pin.kind !== Extension.skill) continue;
      if (!/^[a-z][a-z0-9-]{0,47}$/.test(pin.name) || !/^\d+\.\d+\.\d+$/.test(pin.version) ||
        createHash('sha256').update(pin.content).digest('hex') !== pin.digest) throw new Error('Invalid legacy skill');
      const id = 'imported-' + pin.name;
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, 'SKILL.md'), '---\nname: ' + id + '\nversion: ' + pin.version +
        '\ndescription: ' + pin.name + '\n---\n' + pin.content, { flag: 'wx', mode: 0o600 });
      db.prepare('INSERT INTO skills VALUES(?,0,0)').run(id);
    }
  } finally { db.close(); }
  return pins.map(({ name, kind, version, enabled }) => ({ name, kind, version, previouslyEnabled: !!enabled }));
}

export function migrateVolume(mode: Mode, owner: string, from: string, to: string) {
  if (!/^[a-z][a-z0-9]{0,30}$/.test(owner) || !Object.values(ImportMode).includes(mode)) throw new Error('Invalid owner or migration mode');
  const source = realpathSync.native(from);
  const target = realpathSync.native(to);
  if (source === target || source.startsWith(target + sep) || target.startsWith(source + sep)) throw new Error('Volumes overlap');
  const old = join(source, sourceName);
  const pins = join(source, extensionsName);
  const snapshot = { owner, history: fileHash(old), extensions: existsSync(pins) ? fileHash(pins) : null };
  const report = join(target, M.Manifest);
  const lock = join(target, M.ImportLock);
  const destination = join(target, workspace);
  const home = join(target, local);
  const data = join(home, 'agent');
  const files = join(source, workspace);
  if (mode === ImportMode.Verify) {
    if (existsSync(lock) || readFileSync(join(target, M.OwnerFile), 'utf8') !== owner) throw new Error('Incomplete or incorrect migration');
    const manifest = JSON.parse(readFileSync(report, 'utf8'));
    if (JSON.stringify(manifest.source) !== JSON.stringify(snapshot) || manifest.workspace.digest !== tree(files).digest ||
        manifest.workspace.digest !== tree(destination).digest || manifest.state !== tree(home).digest) throw new Error('Migration verification failed');
    return manifest;
  }
  return database(old, db => {
    const counts = db.prepare('SELECT count(*) AS turns,count(DISTINCT session) AS sessions FROM turns').get();
    if (mode === ImportMode.Plan) return { source: snapshot, workspace: tree(files), counts };
    if (readdirSync(target).some(name => name !== 'lost+found')) throw new Error('Migration requires an empty target volume');
    writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
    const copied = tree(files, destination);
    mkdirSync(data, { recursive: true, mode: 0o700 });
    history(db, data);
    const jobs = schedules(db, data);
    const extensions = personalSkills(pins, home);
    if (copied.digest !== tree(destination).digest || copied.digest !== tree(files).digest ||
      snapshot.history !== fileHash(old) || snapshot.extensions !== (existsSync(pins) ? fileHash(pins) : null)) {
      throw new Error('Snapshot changed during migration');
    }
    const manifest = { source: snapshot, workspace: copied, counts, ...jobs, extensions, state: tree(home).digest };
    writeFileSync(report, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    writeFileSync(join(target, M.OwnerFile), owner, { flag: 'wx', mode: 0o600 });
    unlinkSync(lock);
    return manifest;
  });
}
