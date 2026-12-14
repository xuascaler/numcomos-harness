import type Database from 'better-sqlite3';

import { CoworkMessageEditStore } from '../../main/libs/coworkMessageEditStore';
import { CoworkMessageVersionStore } from '../../main/libs/coworkMessageVersionStore';
import { CoworkForkMode } from '../../shared/cowork/constants';
import type { CoworkGoal } from '../../shared/cowork/goal';
import { buildSearchSnippet } from '../../shared/cowork/searchSnippet';

/**
 * Keep one copy of each message. Desktop snapshots use sequence as a cut point,
 * so expose the same ordering as SessionStore.messages. Restores append the
 * entire suffix in order, without reusing rowids now owned by other sessions.
 * The view and its write triggers are connection-local.
 */
export function createAdvancedStore(db: Database.Database) {
  db.exec(`
    CREATE TEMP VIEW cowork_messages AS
      SELECT rowid AS rowid, rowid AS sequence, id, sessionId AS session_id, role AS type,
        content, timestamp AS created_at, metadata FROM messages;
    CREATE TEMP TRIGGER restore_messages INSTEAD OF INSERT ON cowork_messages BEGIN
      INSERT INTO messages(id,sessionId,role,content,timestamp,metadata)
      VALUES(NEW.id,NEW.session_id,NEW.type,NEW.content,NEW.created_at,NEW.metadata);
    END;
    CREATE TEMP TRIGGER remove_messages INSTEAD OF DELETE ON cowork_messages BEGIN
      DELETE FROM messages WHERE sessionId=OLD.session_id AND id=OLD.id;
    END;
    CREATE TEMP TRIGGER stamp_messages INSTEAD OF UPDATE OF metadata ON cowork_messages BEGIN
      UPDATE messages SET metadata=NEW.metadata WHERE sessionId=OLD.session_id AND id=OLD.id;
    END;
    CREATE TABLE IF NOT EXISTS cowork_session_capsules(
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      version INTEGER, revision INTEGER, capsule_json TEXT, updated_at INTEGER,
      last_source TEXT, last_compacted_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS web_advanced_sessions(
      id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      goal TEXT, parentSessionId TEXT, forkedAt INTEGER, forkedFromMessageId TEXT
    );
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='pinOrder'").get()) {
    db.exec('ALTER TABLE sessions ADD COLUMN pinOrder INTEGER');
  }
  const write = <T>(_id: string, action: () => T) => db.transaction(action).immediate();
  return { messageEdits: new CoworkMessageEditStore(db, write), messageVersions: new CoworkMessageVersionStore(db, write) };
}

/** The desktop stores restore the active native binding and status in the same
 * transaction as the messages. Keep the existing subagent projection writable. */
export function bindAdvancedStore(db: Database.Database) {
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('cowork_sessions') WHERE name='status'").get()) {
      db.exec(`ALTER TABLE cowork_sessions ADD COLUMN status TEXT DEFAULT 'idle';
        UPDATE cowork_sessions SET status=(SELECT status FROM sessions WHERE id=cowork_sessions.id);`);
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS refresh_parent_status AFTER UPDATE OF status ON sessions
      WHEN OLD.status IS NOT NEW.status BEGIN
        UPDATE cowork_sessions SET status=NEW.status WHERE id=NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS restore_parent AFTER UPDATE ON cowork_sessions
      WHEN EXISTS(SELECT 1 FROM sessions WHERE id=NEW.id AND (
        (OLD.status IS NOT NEW.status AND status IS NOT NEW.status) OR
        (OLD.claude_session_id IS NOT NEW.claude_session_id AND nativeId IS NOT NEW.claude_session_id) OR
        (OLD.updated_at IS NOT NEW.updated_at AND updatedAt IS NOT NEW.updated_at)
      )) BEGIN
        UPDATE sessions SET
          status=CASE WHEN OLD.status IS NOT NEW.status THEN NEW.status ELSE status END,
          nativeId=CASE WHEN OLD.claude_session_id IS NOT NEW.claude_session_id THEN NEW.claude_session_id ELSE nativeId END,
          updatedAt=CASE WHEN OLD.updated_at IS NOT NEW.updated_at THEN NEW.updated_at ELSE updatedAt END
        WHERE id=NEW.id;
      END;
    `);
  }).immediate();
}

export function advancedFields(db: Database.Database, id: string) {
  const state = db.prepare(`SELECT a.goal,a.parentSessionId,a.forkedAt,a.forkedFromMessageId,
    s.title AS parentSessionTitle,s.agentId AS parentSessionAgentId
    FROM web_advanced_sessions a LEFT JOIN sessions s ON s.id=a.parentSessionId WHERE a.id=?`)
    .get(id) as { goal: string | null; parentSessionId: string | null; forkedAt: number | null; forkedFromMessageId: string | null } | undefined;
  return { ...state, forkMode: state?.parentSessionId ? CoworkForkMode.Conversation : undefined, goal: state?.goal ? JSON.parse(state.goal) as CoworkGoal : null };
}

export function writeGoal(db: Database.Database, id: string, goal: CoworkGoal | null) {
  db.prepare('INSERT INTO web_advanced_sessions(id,goal) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET goal=excluded.goal')
    .run(id, goal ? JSON.stringify(goal) : null);
}

export function nextPinOrder(db: Database.Database, count = 1) {
  const row = db.prepare('SELECT max(pinOrder) AS maximum FROM sessions WHERE pinned=1').get() as { maximum: number | null };
  return Math.max(Date.now(), (row.maximum ?? 0) + count);
}

export function searchHistory(db: Database.Database, agentId: string, query: string, limit: number) {
  if (!query.trim()) return [];
  const pattern = '%' + query.trim().replace(/[!_%]/g, '!$&') + '%';
  const rows = db.prepare(`
    WITH matched AS (
      SELECT m.sessionId,m.id AS messageId,m.role AS messageType,m.timestamp AS matchedAt,m.rowid AS seq,
        ROW_NUMBER() OVER(PARTITION BY m.sessionId ORDER BY m.rowid DESC) AS rank,
        COUNT(*) OVER(PARTITION BY m.sessionId) AS matchCount
      FROM messages m JOIN sessions s ON s.id=m.sessionId
      WHERE s.agentId=? AND m.role IN ('user','assistant') AND m.content LIKE ? ESCAPE '!'
        AND NOT (m.role='assistant' AND COALESCE(json_extract(m.metadata,'$.isThinking'),0)=1)
    )
    SELECT matched.sessionId,matched.messageId,matched.messageType,matched.matchedAt,matched.matchCount,msg.content
    FROM matched JOIN sessions s ON s.id=matched.sessionId JOIN messages msg ON msg.rowid=matched.seq
    WHERE rank=1 ORDER BY s.updatedAt DESC LIMIT ?
  `).all(agentId, pattern, limit) as Array<{
    sessionId: string; messageId: string; messageType: string; matchedAt: number; matchCount: number; content: string;
  }>;
  return rows.map(({ content, ...row }) => ({ ...row, ...buildSearchSnippet(content, query.trim()) }));
}
