import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';

// Run on the restored copy, before starting a worker. Never print prompts or file contents.
const path = process.argv[2];
if (!path) throw new Error('Expected a restored web.sqlite path');
const db = new DatabaseSync(path, { readOnly: true });
function check(body: unknown, digest: unknown, size?: unknown) {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) throw new Error('Missing history content');
  const bytes = typeof body === 'string' ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: 2097152 });
  if ((size !== undefined && size !== bytes.length) || createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('History digest or length mismatch');
  }
}
try {
  db.exec('PRAGMA query_only=ON; BEGIN');
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('SQLite consistency check failed');
  }
  let files = 0, events = 0;
  const current = db.prepare('PRAGMA table_info(run_files)').all().some(row => row.name === 'blob_key');
  const query = current ? `SELECT f.size,f.digest,CASE WHEN f.blob_key IS NULL THEN f.content ELSE b.body END AS body
    FROM run_files f LEFT JOIN run_blobs b ON f.blob_key=b.digest` : 'SELECT size,digest,content AS body FROM run_files';
  for (const row of db.prepare(query).iterate()) {
    check(row.body, row.digest, row.size);
    files++;
  }
  if (current) {
    for (const row of db.prepare(`SELECT p.body,p.digest,e.seq FROM packed_events p
      LEFT JOIN run_events e ON e.seq=p.seq`).iterate()) {
      if (row.seq === null) throw new Error('Orphaned archive');
      check(row.body, row.digest);
      events++;
    }
    if (db.prepare(`SELECT 1 FROM run_events e WHERE e.kind='text' AND e.text=''
      AND NOT EXISTS (SELECT 1 FROM packed_events p WHERE p.seq=e.seq) LIMIT 1`).get()) {
      throw new Error('Missing event archive');
    }
  }
  console.log(JSON.stringify({ files, events }));
} finally { db.close(); }
