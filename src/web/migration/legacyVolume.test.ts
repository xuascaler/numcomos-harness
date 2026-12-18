import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';

import { Extension, onceSchedule, State } from '../../../apps/web/contract';
import { TaskStatus } from '../../scheduledTask/constants';
import { ManagedWeb as M } from '../../shared/localWeb/managed';
import { ImportMode, migrateVolume } from './legacyVolume';

const temp: string[] = [];
afterEach(() => { for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'web-import-'));
  temp.push(root);
  const old = join(root, 'old'), target = join(root, 'new');
  mkdirSync(target);
  mkdirSync(join(old, 'workspace'), { recursive: true });
  writeFileSync(join(old, 'workspace', 'report.docx'), Buffer.from([0, 70, 250]));
  const source = new Database(join(old, 'web.sqlite'));
  source.exec(`CREATE TABLE turns(seq,session,prompt,answer);
    INSERT INTO turns VALUES(1,'one','ask','answer'),(2,'two','ask','answer');
    CREATE TABLE session_index(session,title,last_seq);
    INSERT INTO session_index VALUES('one','first',1),('two','second',2);
    CREATE TABLE session_display(session,label,pin,updated);
    INSERT INTO session_display VALUES('one','renamed',42,1000),('two',NULL,NULL,2000);
    CREATE TABLE session_branches(session,parent,turn);
    INSERT INTO session_branches VALUES('two','one',1);
    CREATE TABLE tasks(id,name,prompt,schedule,zone,due,enabled,created,updated,readOnly,expectedFile,limits);
    CREATE TABLE task_runs(cursor,id,taskId,session,started,finished,status,failure,deleted)`);
  source.prepare("INSERT INTO tasks VALUES('job','daily','check',?,'UTC',2000,1,1000,1000,1,NULL,'{}')").run(onceSchedule);
  source.prepare("INSERT INTO task_runs VALUES(1,'run','job','one',1000,2000,?,NULL,0)").run(State.done);
  source.close();
  const extensions = new Database(join(old, 'extensions.sqlite'));
  extensions.exec('CREATE TABLE pins(kind,name,version,content,digest,enabled)');
  const insert = extensions.prepare("INSERT INTO pins VALUES(?,?,'1.0.0',?,?,1)");
  insert.run(Extension.skill, 'review', 'test', createHash('sha256').update('test').digest('hex'));
  insert.run(Extension.mcp, 'example', 'SECRET', 'private');
  extensions.close();
  return { old, target, migrate: (mode: Parameters<typeof migrateVolume>[0]) => migrateVolume(mode, 'member', old, target) };
}

test('offline migration preserves history, links and files without enabling legacy automation or copying credentials', () => {
  const { old, target, migrate } = setup();
  expect(migrate(ImportMode.Plan)).toMatchObject({ counts: { sessions: 2, turns: 2 }, workspace: { files: 1 } });
  expect(readdirSync(target)).toEqual([]);
  const result = migrate(ImportMode.Apply);
  expect(migrate(ImportMode.Verify)).toEqual(result);
  expect(JSON.stringify(result)).not.toContain('SECRET');
  expect(() => migrate(ImportMode.Apply)).toThrow('empty target');
  expect(() => migrateVolume(ImportMode.Verify, 'other', old, target)).toThrow('incorrect');
  const home = join(target, 'local-web');
  const db = new Database(join(home, 'agent', 'chat.sqlite'), { readonly: true });
  const tasks = new Database(join(home, 'agent', 'tasks.sqlite'), { readonly: true });
  const skills = new Database(join(home, 'skills', '.skills.sqlite'), { readonly: true });
  try {
    expect(db.prepare("SELECT * FROM sessions WHERE id='one'").get()).toMatchObject({ pinned: 1, title: 'renamed', scheduledTaskId: 'job' });
    expect(db.prepare('SELECT * FROM messages').all()).toHaveLength(4);
    expect(db.prepare("SELECT * FROM web_advanced_sessions WHERE id='two'").get())
      .toMatchObject({ parentSessionId: 'one', forkedFromMessageId: expect.any(String) });
    expect(tasks.prepare('SELECT enabled FROM lobster_scheduled_tasks').get()).toEqual({ enabled: 0 });
    expect(tasks.prepare('SELECT status FROM lobster_scheduled_task_runs').get()).toEqual({ status: TaskStatus.Success });
    expect(skills.prepare('SELECT id,enabled FROM skills').all()).toEqual([{ id: 'imported-review', enabled: 0 }]);
    expect(readFileSync(join(home, 'skills', 'imported-review', 'SKILL.md'), 'utf8')).toContain('test');
  } finally { db.close(); tasks.close(); skills.close(); }
  writeFileSync(join(target, 'workspace', 'report.docx'), 'modified');
  expect(() => migrate(ImportMode.Verify)).toThrow('verification failed');
});

test('refuses overlapping volumes, uncheckpointed data and linked workspace files', () => {
  const { old, target, migrate } = setup();
  expect(() => migrateVolume(ImportMode.Apply, 'member', old, old)).toThrow('overlap');
  linkSync(join(old, 'workspace', 'report.docx'), join(old, 'alias'));
  expect(() => migrate(ImportMode.Apply)).toThrow('link');
  expect(readdirSync(target)).toContain(M.ImportLock);
  writeFileSync(join(old, 'web.sqlite-wal'), 'pending');
  expect(() => migrate(ImportMode.Plan)).toThrow('Checkpoint');
});
