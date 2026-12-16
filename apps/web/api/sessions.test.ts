import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import { discardOtherAccount, forget, receipt, remember } from '../ui/submission';
import { sessions } from './sessions';

test('tab receipts contain only identifiers and are discarded on logout, database or account changes', () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  try {
    const key = '1'.repeat(32), scope = 'alice/db';
    remember(scope, key);
    expect(JSON.parse([...storage.values()][0])).toEqual({ scope, key });
    expect(receipt(scope)).toBe(key);
    discardOtherAccount('bob');
    expect(receipt(scope)).toBeUndefined();
    remember(scope, key);
    expect(receipt('alice/new')).toBeUndefined();
    expect(storage.size).toBe(0);
    remember(scope, key);
    forget();
    expect(storage.size).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

test('legacy rows, literal CJK and mixed search, branch copies and deletions stay consistent', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE turns(seq INTEGER PRIMARY KEY,session TEXT,prompt TEXT,answer TEXT);
    CREATE INDEX session_turns ON turns(session,seq);
    CREATE TABLE session_branches(session PRIMARY KEY,parent,turn);
    INSERT INTO turns(session,prompt,answer) VALUES('one','Original','学习 LobsterAI 的中文检索'),
      ('two','Other','skip'),('one','later','Mixed 中EN文 100% "quoted" 🦞🌏');`);
  try {
    const history = sessions(db);
    expect(sessions(db).scope).toBe(history.scope);
    const search = (q: string) => history.list(new URLSearchParams({ q })).items;
    expect(search('')[0]).toEqual({ id: 'one', title: 'Original' });
    for (const q of ['学', '中文', '中文检索', 'LOBSterAI', '中en文', '100%', '"quoted"', 'ed 中', '🦞', '🦞🌏', '%', 'AI']) {
      expect(search(q)).toEqual([{ id: 'one', title: 'Original' }]);
    }
    expect(search('one OR two')).toEqual([]);
    expect(search('中文检索学')).toEqual([]);
    db.exec(`INSERT INTO turns(session,prompt,answer) SELECT 'copy',prompt,answer FROM turns WHERE session='one';
      INSERT INTO session_branches VALUES('copy','one',2);DELETE FROM turns WHERE session='one'`);
    expect(search('检索')).toEqual([{ id: 'copy', title: 'Original', branch: 2 }]);
    expect(search('lobsterai')).toEqual(search('检索'));
    db.exec("DELETE FROM turns WHERE session='copy'");
    expect(search('中')).toEqual([]);
    expect(search('lobsterai')).toEqual([]);
    expect(search('')).toEqual([{ id: 'two', title: 'Other' }]);
  } finally { db.close(); }
});

test('message and session cursors survive new inserts without repeating rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE turns(seq INTEGER PRIMARY KEY,session TEXT,prompt TEXT,answer TEXT);
    CREATE INDEX session_turns ON turns(session,seq);
    CREATE TABLE session_branches(session PRIMARY KEY,parent,turn)`);
  try {
    const history = sessions(db);
    const add = db.prepare('INSERT INTO turns(session,prompt,answer) VALUES(?,?,?)');
    for (let i = 0; i < 120; i++) add.run('s' + i, String(i), 'ok');
    const a = history.list(new URLSearchParams());
    expect(a.more).toBe(true);
    add.run('recent', 'fresh', 'answer');
    const b = history.list(new URLSearchParams({ before: String(a.next) }));
    expect(b.items[0].id).toBe('s' + (119 - a.items.length));
    for (let i = 0; i < 41; i++) add.run('chat', String(i), 'reply');
    const p = history.page('chat', null);
    expect(p.messages).toHaveLength(40);
    expect(p.skipped).toBe(21);
    add.run('chat', 'after', 'more');
    const q = history.page('chat', String(p.next));
    const first = history.page('chat', String(q.next));
    expect(first.next).toBeNull();
    expect([...first.messages, ...q.messages, ...p.messages].filter((_, i) => !(i % 2)).map(m => m.content))
      .toEqual(Array.from({ length: 41 }, (_, i) => String(i)));
    expect(() => history.page('chat', '-1')).toThrow(SyntaxError);
  } finally { db.close(); }
});
