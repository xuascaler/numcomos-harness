import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { Progress, type RunEvent, State } from '../contract';

const day = 86400000;
const hash = (content: string) => createHash('sha256').update(content).digest('hex');
const unpack = (data: Uint8Array) => inflateRawSync(data, { maxOutputLength: 2097152 }).toString('utf8');

function retention() {
  const archive = Number(process.env.EVENT_ARCHIVE_DAYS ?? 30);
  const keep = Number(process.env.USAGE_RETENTION_DAYS ?? 0);
  if (![archive,keep].every(n => Number.isInteger(n) && n >= 0 && n <= 36500) || keep === 1) {
    throw new Error('Invalid history retention');
  }
  return { archive, keep };
}

export function historyStorage(db: DatabaseSync) {
  const { archive, keep } = retention();
  if (!db.prepare('PRAGMA table_info(run_files)').all().some(r => r.name === 'blob_key')) {
    db.exec('ALTER TABLE run_files ADD COLUMN blob_key TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS run_blobs(digest TEXT PRIMARY KEY,body BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS file_blob ON run_files(blob_key);
    CREATE INDEX IF NOT EXISTS legacy_file ON run_files(runId) WHERE blob_key IS NULL;
    CREATE TRIGGER IF NOT EXISTS release_blob AFTER DELETE ON run_files WHEN OLD.blob_key IS NOT NULL
      BEGIN DELETE FROM run_blobs WHERE digest=OLD.blob_key AND NOT EXISTS(
        SELECT 1 FROM run_files WHERE blob_key=OLD.blob_key); END;
    CREATE TABLE IF NOT EXISTS packed_events(seq INTEGER PRIMARY KEY,body BLOB NOT NULL,digest TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS release_event AFTER DELETE ON run_events
      BEGIN DELETE FROM packed_events WHERE seq=OLD.seq; END;
    CREATE INDEX IF NOT EXISTS event_storage ON run_events(at) WHERE kind='${Progress.text}' AND text<>'';
    CREATE TABLE IF NOT EXISTS usage_daily(day TEXT,provider TEXT,model TEXT,input INTEGER,output INTEGER,calls INTEGER,
      PRIMARY KEY(day,provider,model));`);
  function store(digest: string, content: string) {
    if (!db.prepare('SELECT 1 FROM run_blobs WHERE digest=?').get(digest)) {
      db.prepare('INSERT INTO run_blobs VALUES(?,?)').run(digest, deflateRawSync(content));
    }
  }
  function save(id: string, run: string, name: string, content: string, digest: string, size: number) {
    store(digest, content);
    db.prepare("INSERT INTO run_files(id,runId,name,content,digest,size,blob_key) VALUES(?,?,?,'',?,?,?)")
      .run(id,run,name,digest,size,digest);
  }
  function file(runId: string, id?: string, name?: string) {
    const row = db.prepare(`SELECT f.id,name,content,size,f.digest,blob_key,body FROM run_files f
      LEFT JOIN run_blobs b ON f.blob_key=b.digest WHERE runId=? AND
      ${id !== undefined ? 'f.id=?' : 'name=?'} ORDER BY f.rowid DESC LIMIT 1`).get(runId,id ?? name ?? '');
    if (!row) return;
    try {
      const content = row.blob_key ? unpack(row.body as Uint8Array) : String(row.content);
      if (Buffer.byteLength(content) !== row.size || hash(content) !== row.digest) return;
      return { id: row.id, name: row.name, content, size: row.size, digest: row.digest };
    } catch { return; }
  }
  function events(id: string, after: number): RunEvent[] {
    const rows = db.prepare(`SELECT e.seq,e.at,e.kind,e.text,p.body,p.digest FROM run_events e LEFT JOIN packed_events p
      ON p.seq=e.seq WHERE runId=? AND e.seq>? ORDER BY e.seq LIMIT 100`).all(id,after);
    return rows.map(({ body, digest, ...row }) => {
      if (body) {
        const content = unpack(body as Uint8Array);
        if (hash(content) !== digest) throw new Error('Corrupt archived event');
        row.text = content;
      }
      return row as RunEvent;
    });
  }

  // Run in one transaction. The caller controls the frequency and each pass has a bounded work set.
  function compact(now: number) {
    const old = db.prepare(`SELECT id,content,digest,size FROM run_files WHERE blob_key IS NULL LIMIT 8`).all();
    for (const file of old) {
      const content = String(file.content);
      if (hash(content) !== file.digest || Buffer.byteLength(content) !== file.size) continue;
      store(file.digest, content);
      db.prepare("UPDATE run_files SET blob_key=digest,content='' WHERE id=?").run(file.id);
    }
    if (archive) {
      const rows = db.prepare(`SELECT e.seq,e.text FROM run_events e JOIN task_runs r ON r.id=e.runId
        WHERE e.kind='${Progress.text}' AND e.text<>'' AND e.at<? AND r.finished IS NOT NULL
        AND r.status IN (?,?,?,?) ORDER BY e.at LIMIT 100`)
        .all(now-archive*day, State.done,State.failed,State.cancelled,State.archived);
      for (const event of rows) {
        const text = String(event.text);
        db.prepare('INSERT INTO packed_events VALUES(?,?,?)').run(event.seq,deflateRawSync(text),hash(text));
        db.prepare("UPDATE run_events SET text='' WHERE seq=?").run(event.seq);
      }
    }
    if (!keep) return;
    const before = now - keep * day;
    const last = db.prepare('SELECT max(rowid) AS id FROM (SELECT rowid FROM model_usage WHERE at<? ORDER BY rowid LIMIT 1000)').get(before)?.id;
    if (last) {
      db.prepare(`INSERT INTO usage_daily SELECT date(at/1000,'unixepoch'),provider,model,sum(input),sum(output),count(*)
        FROM model_usage WHERE at<? AND rowid<=? GROUP BY 1,2,3
        ON CONFLICT(day,provider,model) DO UPDATE SET input=input+excluded.input,
          output=output+excluded.output,calls=calls+excluded.calls`).run(before,last);
      db.prepare('DELETE FROM model_usage WHERE at<? AND rowid<=?').run(before,last);
    }
    db.prepare('DELETE FROM model_slots WHERE rowid IN (SELECT rowid FROM model_slots WHERE at<? LIMIT 1000)').run(before);
  }
  return { save, file, events, compact };
}

export function historyStats(db: DatabaseSync) {
  const { archive, keep } = retention();
  const row = db.prepare(`SELECT (SELECT count(*) FROM usage_daily) AS summaries,
    (SELECT count(*) FROM run_files) AS snapshots,
    (SELECT count(*) FROM run_blobs) AS blobs, (SELECT count(*) FROM packed_events) AS archived,
    (SELECT coalesce(sum(size),0) FROM run_files) AS original,
    (SELECT coalesce(sum(length(body)),0) FROM run_blobs) +
      (SELECT coalesce(sum(size),0) FROM run_files WHERE blob_key IS NULL) AS stored`).get()!;
  return { at: Date.now(), archiveDays: archive, usageDays: keep, summaries: Number(row.summaries),
    snapshots: Number(row.snapshots), blobs: Number(row.blobs), archived: Number(row.archived),
    original: Number(row.original), stored: Number(row.stored) };
}
