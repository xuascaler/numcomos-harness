import type { DatabaseSync } from 'node:sqlite';

import { COWORK_SESSION_PAGE_SIZE } from '../../../src/shared/cowork/constants';
import { type Message, Role, type SessionPage } from '../contract';
import { atomic } from './runs';

function cursor(value: string | null) {
  if (value === null) return Number.MAX_SAFE_INTEGER;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw new SyntaxError();
  return n;
}

// Encode distinct single characters and adjacent pairs as FTS tokens. Numeric ranges do not
// overlap, and only ASCII A-Z is folded to match SQLite lower() on this deployment.
function searchTerms(texts: string[], query = false) {
  const tokens = new Set<number>();
  for (const text of texts) {
    let previous = -1;
    for (const char of text) {
      const code = char.codePointAt(0)!;
      const folded = code >= 65 && code <= 90 ? code + 32 : code;
      if (!query || char === text) tokens.add(folded);
      if (previous >= 0) tokens.add((previous + 1) * 0x110000 + folded);
      previous = folded;
    }
  }
  return Array.from(tokens, value => 't' + value.toString(36));
}

export function sessions(db: DatabaseSync) {
  db.function('search_terms', { deterministic: true }, (prompt, answer) =>
    searchTerms([String(prompt), String(answer)]).join(' '));
  // Migrate once. Triggers also cover imports, branch copies and crash recovery commits.
  atomic(db, () => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_index'").get()) {
      db.exec(`CREATE TABLE session_index(session TEXT PRIMARY KEY,title TEXT NOT NULL,last_seq INTEGER NOT NULL);
        CREATE UNIQUE INDEX session_recency ON session_index(last_seq);
        INSERT INTO session_index SELECT session,substr(prompt,1,48),
          (SELECT max(seq) FROM turns t WHERE t.session=turns.session)
          FROM turns WHERE seq IN (SELECT min(seq) FROM turns GROUP BY session);
        CREATE TRIGGER session_insert AFTER INSERT ON turns BEGIN
          INSERT INTO session_index VALUES(new.session,substr(new.prompt,1,48),new.seq)
            ON CONFLICT(session) DO UPDATE SET last_seq=new.seq;
        END;
        CREATE TRIGGER session_delete AFTER DELETE ON turns BEGIN
          DELETE FROM session_index WHERE session=old.session AND NOT EXISTS
            (SELECT 1 FROM turns WHERE session=old.session);
          UPDATE session_index SET title=(SELECT substr(prompt,1,48) FROM turns WHERE session=old.session ORDER BY seq LIMIT 1),
            last_seq=(SELECT max(seq) FROM turns WHERE session=old.session) WHERE session=old.session;
        END;`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS web_identity(id TEXT PRIMARY KEY);
      INSERT INTO web_identity SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS(SELECT 1 FROM web_identity)`);
    if (db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()?.enabled &&
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='turn_terms'").get()) {
      db.exec(`CREATE VIRTUAL TABLE turn_terms USING fts5(terms,content='',detail=none,columnsize=0,tokenize='ascii');
        INSERT INTO turn_terms(rowid,terms) SELECT seq,search_terms(prompt,answer) FROM turns;
        CREATE TRIGGER search_insert AFTER INSERT ON turns BEGIN
          INSERT INTO turn_terms(rowid,terms) VALUES(new.seq,search_terms(new.prompt,new.answer));
        END;
        CREATE TRIGGER search_delete AFTER DELETE ON turns BEGIN
          INSERT INTO turn_terms(turn_terms,rowid,terms) VALUES('delete',old.seq,search_terms(old.prompt,old.answer));
        END;`);
    }
  });
  const indexed = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='turn_terms'").get();
  const scope = String(db.prepare('SELECT id FROM web_identity').get()!.id);

  function list(params: URLSearchParams) {
    const raw = params.get('offset') ?? '0';
    const q = params.get('q')?.trim() ?? '';
    if (!/^\d{1,8}$/.test(raw) || q.length > 128 || q.includes('\0')) throw new SyntaxError();
    const before = cursor(params.get('before'));
    // The index only narrows candidates. SQLite still checks the exact, literal substring.
    const terms = indexed && q ? searchTerms([q], true).slice(0, 12).join(' AND ') : '';
    const filter = q ? `AND s.session IN (SELECT t.session FROM turns t
      ${terms ? 'JOIN turn_terms ON turn_terms.rowid=t.seq WHERE turn_terms MATCH ? AND' : 'WHERE'}
      (instr(lower(t.prompt),lower(?)) OR instr(lower(t.answer),lower(?))))` : '';
    const args = [...(terms ? [terms] : []), ...(q ? [q, q] : [])];
    const rows = db.prepare(`SELECT s.session AS id,s.title,s.last_seq,b.turn AS branch FROM session_index s
      LEFT JOIN session_branches b ON b.session=s.session WHERE s.last_seq<? ${filter}
      ORDER BY s.last_seq DESC LIMIT ? OFFSET ?`).all(before, ...args, COWORK_SESSION_PAGE_SIZE + 1, Number(raw));
    const more = rows.length > COWORK_SESSION_PAGE_SIZE;
    if (more) rows.pop();
    const next = more ? rows.at(-1)?.last_seq : null;
    const items = rows.map(row => ({ id: row.id, title: row.title, ...(row.branch !== null && { branch: row.branch }) }));
    return { items, more, next };
  }

  function page(id: string, before: string | null, limit = 20): SessionPage {
    const rows = db.prepare(`SELECT seq,prompt,answer FROM turns WHERE session=? AND seq<?
      ORDER BY seq DESC LIMIT ?`).all(id, cursor(before), limit).reverse();
    const first = Number(rows[0]?.seq);
    const skipped = rows.length && Number(db.prepare('SELECT count(*) AS n FROM turns WHERE session=? AND seq<?')
      .get(id, first)?.n);
    const messages: Message[] = rows.flatMap(row => [
      { role: Role.user, content: String(row.prompt) }, { role: Role.assistant, content: String(row.answer) },
    ]);
    return { messages, skipped, next: skipped ? first : null };
  }

  function submission(key: string) {
    const run = db.prepare(`SELECT id,session,status,prompt FROM task_runs WHERE dedup=? AND taskId IS NULL AND deleted=0`)
      .get(JSON.stringify([null, key]));
    return run && { ...run, history: page(String(run.session), null) };
  }
  return { list, page, submission, scope };
}
