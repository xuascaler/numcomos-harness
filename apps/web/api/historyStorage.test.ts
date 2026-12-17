import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { Progress, State } from '../contract';
import { historyStats, historyStorage } from './historyStorage';
import { createRuns } from './runs';
import { Workspace, workspaceStats } from './workspace';

test('compaction preserves cursor replay, deduplicates snapshots and only deletes unreferenced content', async () => {
  vi.stubEnv('EVENT_ARCHIVE_DAYS','5');
  vi.stubEnv('USAGE_RETENTION_DAYS','7');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE turns(session,prompt,answer); CREATE TABLE native_sessions(session PRIMARY KEY,native)');
    const runs = createRuns(db,undefined,'model');
    const storage = historyStorage(db);
    const one = runs.claim({prompt:'one'}), two = runs.claim({prompt:'two'});
    const content = 'data'.repeat(500);
    const digest = createHash('sha256').update(content).digest('hex');
    db.prepare('INSERT INTO run_files(id,runId,name,content,digest,size) VALUES(?,?,?,?,?,?)')
      .run('first',one.id,'old.txt',content,digest,content.length);
    storage.save('second',two.id,'new.txt',content,digest,content.length);
    db.prepare('UPDATE task_runs SET status=?,finished=1 WHERE id=?').run(State.done,one.id);
    for (const r of [one,two]) {
      db.prepare('INSERT INTO run_events(runId,at,kind,text) VALUES(?,1,?,?)').run(r.id,Progress.text,content);
    }
    db.exec("INSERT INTO model_slots VALUES(1,'p','main',1,0); INSERT INTO model_usage VALUES('first',1,'m',2,3,'p')");
    const before = runs.events(one.id,0);
    runs.compact(); runs.compact();
    expect(historyStats(db)).toMatchObject({snapshots:2,blobs:1,archived:1,original:4000,usageDays:7,archiveDays:5,summaries:1});
    expect(runs.events(one.id,0)).toEqual(before);
    expect(runs.file(one.id,'first')?.content).toBe(content);
    expect(db.prepare('SELECT * FROM model_slots').all()).toHaveLength(0);
    expect(db.prepare('SELECT * FROM usage_daily').get()).toMatchObject({input:2,output:3,calls:1});
    const dir = mkdtempSync(join(tmpdir(),'web-recovery-'));
    try {
      const path = join(dir,'web.sqlite');
      await backup(db,path);
      const check = () => execFileSync(process.execPath,['deploy/verifyHistory.ts',path], { encoding:'utf8', stdio:'pipe' });
      expect(JSON.parse(check())).toEqual({files:2,events:1});
      const restored = new DatabaseSync(path);
      restored.exec("UPDATE run_files SET digest='corrupt'");
      restored.close();
      expect(check).toThrow();
    } finally { rmSync(dir,{recursive:true,force:true}); }
    runs.erase(one.session);
    expect(historyStats(db)).toMatchObject({snapshots:1,blobs:1,archived:0});
    expect(runs.file(two.id,'second')?.content).toBe(content);
    runs.erase(two.session);
    expect(historyStats(db).blobs).toBe(0);
  } finally { db.close(); vi.unstubAllEnvs(); }
});

test('workspace quota measures file growth, including uploads, and allows shrinking', () => {
  const root = mkdtempSync(join(tmpdir(),'web-quota-'));
  vi.stubEnv('WORKSPACE_QUOTA_MB','1');
  try {
    const files = new Workspace(root);
    files.write('a.txt','x'.repeat(500000));
    files.upload('b.txt', Buffer.alloc(520000));
    expect(() => files.upload('more.txt',Buffer.alloc(30000))).toThrow(RangeError);
    files.write('a.txt','new');
    expect(workspaceStats(root)?.used).toBe(520003);
    files.upload('more.txt',Buffer.alloc(30000));
  } finally { vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}); }
});
