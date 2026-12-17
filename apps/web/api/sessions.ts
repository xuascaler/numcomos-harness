import type { DatabaseSync } from 'node:sqlite';

import { COWORK_SESSION_PAGE_SIZE } from '../../../src/shared/cowork/constants';
import { COWORK_RAIL_TOOLTIP_PREVIEW_MAX_LENGTH, getCoworkRailPreview } from '../../../src/shared/cowork/rail';
import { buildSearchSnippet } from '../../../src/shared/cowork/searchSnippet';
import { type Message, Role, type SessionPage, State } from '../contract';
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
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_display'").get()) {
      // Legacy turns only have sequence numbers. Prefer the last completed run, otherwise use
      // the migration time. The session index still orders ties by the last recorded turn.
      db.exec(`CREATE TABLE session_display (
          session TEXT PRIMARY KEY, label TEXT, pin INTEGER, updated INTEGER NOT NULL
        );
        CREATE TRIGGER session_display_insert AFTER INSERT ON turns BEGIN
          INSERT INTO session_display(session,updated) VALUES(new.session,CAST(unixepoch('subsec')*1000 AS INTEGER))
            ON CONFLICT(session) DO UPDATE SET updated=excluded.updated;
        END;
        CREATE TRIGGER session_display_delete AFTER DELETE ON session_index BEGIN
          DELETE FROM session_display WHERE session=old.session;
        END;`);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_runs'").get()) {
        db.prepare(`INSERT INTO session_display(session,updated)
          SELECT s.session,max(r.finished) FROM session_index s JOIN task_runs r ON s.session=r.session
          WHERE r.status=? AND r.finished>0 GROUP BY s.session`).run(State.done);
      }
      db.prepare('INSERT OR IGNORE INTO session_display(session,updated) SELECT session,? FROM session_index')
        .run(Date.now());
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

  function list(params: URLSearchParams, ids?: string[]) {
    const raw = params.get('offset') ?? '0';
    const q = params.get('q')?.trim() ?? '';
    if (!/^\d{1,8}$/.test(raw) || q.length > 128 || q.includes('\0')) throw new SyntaxError();
    const before = cursor(params.get('before'));
    const renderer = params.has('renderer');
    const size = renderer ? Math.min(500, cursor(params.get('limit') ?? String(COWORK_SESSION_PAGE_SIZE))) : COWORK_SESSION_PAGE_SIZE;
    const title = params.get('title')?.trim() ?? '';
    const since = Number(params.get('since') ?? 0);
    if (title.length > 256 || !Number.isSafeInteger(since) ||
        (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => typeof id !== 'string')))) throw new SyntaxError();
    // The index only narrows candidates. SQLite still checks the exact, literal substring.
    const terms = indexed && q ? searchTerms([q], true).slice(0, 12).join(' AND ') : '';
    const filter = q ? `AND s.session IN (SELECT t.session FROM turns t
      ${terms ? 'JOIN turn_terms ON turn_terms.rowid=t.seq WHERE turn_terms MATCH ? AND' : 'WHERE'}
      (instr(lower(t.prompt),lower(?)) OR instr(lower(t.answer),lower(?))))` : '';
    const args = [...(terms ? [terms] : []), ...(q ? [q, q] : []), ...(title ? [title] : []),
      ...(ids ? [JSON.stringify(ids)] : [])];
    const order = renderer && params.has('pinnedFirst') ? 'd.pin DESC,' : '';
    const rows = db.prepare(`SELECT s.session AS id,coalesce(d.label,s.title) AS title,s.last_seq,b.turn AS branch,
      d.pin,d.updated FROM session_index s JOIN session_display d ON d.session=s.session
      LEFT JOIN session_branches b ON b.session=s.session WHERE s.last_seq<? ${filter}
      ${title ? 'AND instr(lower(coalesce(d.label,s.title)),lower(?))' : ''}
      ${ids ? 'AND s.session IN (SELECT value FROM json_each(?))' : ''}
      ${params.has('pinnedOnly') ? 'AND d.pin IS NOT NULL' : ''}
      AND d.updated>=? ORDER BY ${order}s.last_seq DESC LIMIT ? OFFSET ?`).all(before, ...args, since, size + 1, Number(raw));
    const more = rows.length > size;
    if (more) rows.pop();
    const items = rows.map(row => ({ id: row.id, title: row.title,
      ...(renderer && { updatedAt: row.updated, pinOrder: row.pin }), ...(row.branch !== null && { branch: row.branch }) }));
    if (q && params.has('matches')) {
      const match = db.prepare(`SELECT seq,prompt,answer FROM turns WHERE session=?
        AND (instr(lower(prompt),lower(?)) OR instr(lower(answer),lower(?))) ORDER BY seq DESC LIMIT 1`);
      const position = db.prepare('SELECT count(*) AS n FROM turns WHERE session=? AND seq<?');
      return { items: renderer ? items : [], next: null, more, matches: rows.map(row => {
        const hit = match.get(row.id, q, q)!;
        const index = Number(position.get(row.id, hit.seq)!.n) * 2;
        const assistant = String(hit.answer).toLowerCase().includes(q.toLowerCase());
        return { sessionId: row.id, messageId: row.id + '-' + (assistant ? index + 1 : index),
          messageType: assistant ? Role.assistant : Role.user, matchedAt: row.updated, matchCount: 1,
          ...buildSearchSnippet(String(assistant ? hit.answer : hit.prompt), q) };
      }) };
    }
    const next = more ? rows.at(-1)?.last_seq : null;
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

  function window(id: string, params: URLSearchParams) {
    const offset = Number(params.get('offset'));
    const limit = cursor(params.get('limit'));
    if (!Number.isSafeInteger(offset) || offset < 0 || limit > 500) throw new SyntaxError();
    const total = Number(db.prepare('SELECT count(*) AS n FROM turns WHERE session=?').get(id)?.n) * 2;
    const rows = db.prepare('SELECT prompt,answer FROM turns WHERE session=? ORDER BY seq LIMIT ? OFFSET ?')
      .all(id, Math.ceil((offset % 2 + limit) / 2), Math.floor(offset / 2));
    const messages = rows.flatMap(row => [
      { role: Role.user, content: String(row.prompt) }, { role: Role.assistant, content: String(row.answer) },
    ]).slice(offset % 2, offset % 2 + limit);
    return { messages, offset, total };
  }

  function rail(id: string, timestamp: number) {
    const rows = db.prepare(`SELECT substr(prompt,1,2000) AS prompt,substr(answer,1,2000) AS answer,
      length(prompt) AS userSize,length(answer) AS assistantSize FROM turns WHERE session=? ORDER BY seq`).all(id);
    return rows.flatMap((row, index) => [Role.user, Role.assistant].map((type, i) => {
      const messageOffset = index * 2 + i;
      return { messageId: id + '-' + messageOffset, messageOffset, type, sequence: null, timestamp,
        contentLen: i ? row.assistantSize : row.userSize,
        preview: getCoworkRailPreview(String(i ? row.answer : row.prompt), '', COWORK_RAIL_TOOLTIP_PREVIEW_MAX_LENGTH) };
    }));
  }

  function submission(key: string) {
    const run = db.prepare(`SELECT id,session,status,prompt FROM task_runs WHERE dedup=? AND taskId IS NULL AND deleted=0`)
      .get(JSON.stringify([null, key]));
    return run && { ...run, history: page(String(run.session), null) };
  }
  function display(id: string) {
    return db.prepare(`SELECT coalesce(d.label,s.title) AS title,d.pin AS pinOrder,d.updated AS updatedAt
      FROM session_display d JOIN session_index s ON d.session=s.session WHERE d.session=?`).get(id);
  }
  function update(id: string, data: { title?: string; pinned?: boolean }) {
    if (typeof data?.title === 'string' && data.title.trim() && data.title.length <= 256) {
      db.prepare('UPDATE session_display SET label=? WHERE session=?').run(data.title.trim(), id);
    } else if (typeof data?.pinned === 'boolean') {
      db.prepare('UPDATE session_display SET pin=? WHERE session=?').run(data.pinned ? Date.now() : null, id);
    } else throw new SyntaxError();
    return display(id);
  }
  return { list, page, window, rail, submission, scope, display, update };
}
