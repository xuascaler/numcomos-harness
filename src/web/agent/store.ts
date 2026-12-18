import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import type { AgentManager } from '../../main/agentManager';
import type { CoworkMessage, CoworkStore } from '../../main/coworkStore';
import type { CoworkContinuityCapsule } from '../../main/libs/agentEngine/coworkContinuityCapsule';
import type { DshAdapterSessionRecord, DshCoworkStorePort } from '../../main/libs/agentEngine/dshRuntimeAdapter';
import type { LobsterSchedulerBridgePort } from '../../main/libs/dsh/dshHostBridgeWiring';
import type { ExecuteDshScheduledTaskDeps } from '../../main/libs/dsh/dshScheduledTurn';
import type { AgentModelSelectionMode } from '../../shared/agent/constants';
import { type CoworkSessionSource, CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { DEFAULT_DSH_PERMISSION_PRESET, DshDeliveryOutcome, DshPermissionPreset, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { LocalNotice } from '../../shared/localWeb/constants';
import type { OnlineEditors } from '../office/online';
import type { WorkspaceAgent } from '../workspaces/constants';
import { advancedFields, createAdvancedStore, writeGoal } from './advancedStore';
import { AgentError, AgentRole, type AgentSessionSummary } from './constants';
import type { WebCoordinator } from './coordinator';

export interface AgentProfile {
  name: string;
  systemPrompt?: string;
  model?: string;
  modelSelectionMode?: AgentModelSelectionMode;
  skillIds?: string[];
}

export interface AgentOptions {
  dataDir: string;
  coordinator?: WebCoordinator;
  manager?: Pick<AgentManager, 'getAgent' | 'updateAgent'>;
  sharedDataDir?: string;
  agentId: string;
  agent?: AgentProfile;
  getAgent?: () => AgentProfile | undefined;
  listAgents?: () => WorkspaceAgent[];
  agentDataDir?: (id: string) => string;
  workingDirectoryFor?: (id: string) => string;
  getScheduler?: () => LobsterSchedulerBridgePort;
  onlineEditors?: OnlineEditors;
  channelsBundleDir?: string | null;
  forgetImSession?: (id: string) => void;
  imDelivery?: () => Pick<ExecuteDshScheduledTaskDeps, 'channelsBridge' | 'channelsBundleDir'>;
  resolveCwd?: (requested: string) => string;
  diskRoot?: string;
  preferencesDir?: string;
  skillsDir?: string;
  managedModel?: import('./config').ModelConfig;
  managedMedia?: import('../media/managed').ManagedMedia;
}

type Row = AgentSessionSummary & { createdAt: number; nativeId: string | null; scheduled: number; permissionPreset: string | null };

interface MessageRow {
  id: string;
  type: CoworkMessage['type'];
  content: string;
  timestamp: number;
  metadata: string | null;
}

function decode(row: MessageRow): CoworkMessage {
  return { ...row, metadata: row.metadata ? JSON.parse(row.metadata) : undefined };
}

/** DSH can create a chat for a registered Agent before that Agent opens its first browser tab. */
export function insertWebSession(db: Database.Database, input: {
  id: string; agentId: string; title: string; cwd: string; permissionPreset: DshPermissionPreset;
  taskId?: string; source?: CoworkSessionSource; updatedAt?: number;
}) {
  const { id, agentId, title, cwd, permissionPreset, taskId, source, updatedAt = Date.now() } = input;
  db.prepare('INSERT INTO sessions(id,title,updatedAt,scheduled,cwd,permissionPreset,scheduledTaskId,createdAt,agentId,source) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id, title, updatedAt, Number(!!taskId), cwd, permissionPreset, taskId ?? null, updatedAt, agentId, source ?? null);
  db.prepare('INSERT INTO cowork_sessions(id,agent_id,title,updated_at) VALUES(?,?,?,?)')
    .run(id, agentId, title, updatedAt);
}

/** The same store port as desktop Cowork, scoped to one registered agent. */
export class SessionStore implements DshCoworkStorePort {
  readonly db: Database.Database;
  readonly messageEdits: ReturnType<typeof createAdvancedStore>['messageEdits'];
  readonly messageVersions: ReturnType<typeof createAdvancedStore>['messageVersions'];
  private readonly preferences: Database.Database;
  private handles = 1;
  constructor(readonly root: string, readonly options: AgentOptions) {
    this.db = new Database(join(options.sharedDataDir ?? options.dataDir, 'chat.sqlite'));
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, updatedAt INTEGER NOT NULL, nativeId TEXT
      );
      CREATE TABLE IF NOT EXISTS messages(
        sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_session ON messages(sessionId);
      CREATE TABLE IF NOT EXISTS document_sessions(
        id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        filePath TEXT NOT NULL
      );
    `);
    // Upgrade prototype conversations in place; never recreate a user's chat DB.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='id'").get()) {
      this.runSessionTransaction(() => this.db.exec(`
        ALTER TABLE sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'idle';
        ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN id TEXT;
        ALTER TABLE messages ADD COLUMN timestamp INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN metadata TEXT;
        UPDATE messages SET id=lower(hex(randomblob(16)));
        CREATE UNIQUE INDEX by_message ON messages(sessionId,id);
      `));
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='cwd'").get()) {
      this.runSessionTransaction(() => {
        this.db.exec('ALTER TABLE sessions ADD COLUMN cwd TEXT; ALTER TABLE sessions ADD COLUMN permissionPreset TEXT;');
        this.db.prepare('UPDATE sessions SET cwd = ?').run(this.root);
      });
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='scheduledTaskId'").get()) {
      this.runSessionTransaction(() => this.db.exec(`
        ALTER TABLE sessions ADD COLUMN scheduledTaskId TEXT;
        CREATE UNIQUE INDEX by_scheduled_task ON sessions(scheduledTaskId);
      `));
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='imPlatform'").get()) {
      this.runSessionTransaction(() => this.db.exec(`
        ALTER TABLE sessions ADD COLUMN imPlatform TEXT;
        ALTER TABLE sessions ADD COLUMN modelOverride TEXT;
        ALTER TABLE sessions ADD COLUMN createdAt INTEGER;
        UPDATE sessions SET createdAt=updatedAt;
      `));
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='agentId'").get()) {
      this.runSessionTransaction(() => this.db.exec(`
        ALTER TABLE sessions ADD COLUMN agentId TEXT NOT NULL DEFAULT 'main';
        CREATE INDEX by_agent ON sessions(agentId,updatedAt);
        DROP INDEX IF EXISTS by_scheduled_task;
        CREATE UNIQUE INDEX by_scheduled_task ON sessions(agentId,scheduledTaskId);
      `));
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='thinkingLevel'").get()) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN thinkingLevel TEXT');
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='source'").get()) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN source TEXT');
    }
    const advanced = createAdvancedStore(this.db);
    this.messageEdits = advanced.messageEdits;
    this.messageVersions = advanced.messageVersions;
    this.preferences = options.preferencesDir ? new Database(join(options.preferencesDir, 'web-settings.sqlite')) : this.db;
    this.preferences.exec('CREATE TABLE IF NOT EXISTS web_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
    // Keep receipts for acknowledged requests. Never replay a potentially
    // effectful submission automatically after a process crash.
    this.db.exec('CREATE INDEX IF NOT EXISTS by_submission ON messages(id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS by_native ON sessions(nativeId)');
    this.runSessionTransaction(() => {
      this.db.prepare(`UPDATE messages SET metadata=json_set(metadata,'$.dshDelivery',?)
        WHERE role=? AND sessionId IN (SELECT id FROM sessions WHERE status=? AND agentId=?)
        AND json_extract(metadata,'$.submissionOwner')=?
        AND json_extract(metadata,'$.webAccepted') IS NULL AND json_extract(metadata,'$.dshDelivery') IS NULL`)
        .run(DshDeliveryOutcome.Unconfirmed, AgentRole.User, Status.Running, options.agentId, options.agentId);
      const interrupted = this.db.prepare(`SELECT id, scheduled, imPlatform FROM sessions
        WHERE status=? AND agentId=?`).all(Status.Running, options.agentId) as Pick<Row, 'id' | 'scheduled' | 'imPlatform'>[];
      for (const row of interrupted) {
        // A shared DSH Host can already be following a live turn for this Agent.
        if (options.coordinator?.external.isFollowing(row.id)) continue;
        this.db.prepare('UPDATE sessions SET status=? WHERE id=?').run(Status.Idle, row.id);
        // The scheduler and IM have their own recovery flow. For interactive
        // chats, record one localized notice, without changing the native binding.
        if (row.scheduled || row.imPlatform) continue;
        this.addMessage(row.id, { type: AgentRole.System, content: '', metadata: { kind: LocalNotice.Interrupted } });
      }
    });
  }

  /** The shared DSH listener outlives individual Agent adapters. */
  retain() {
    this.handles++;
  }

  close() {
    if (--this.handles > 0) return;
    if (this.preferences !== this.db) this.preferences.close();
    this.db.close();
  }

  get defaultPreset() {
    const row = this.preferences.prepare("SELECT value FROM web_settings WHERE name='permissionPreset'").get() as { value: string } | undefined;
    return parseDshPermissionPreset(row?.value) ?? DEFAULT_DSH_PERMISSION_PRESET;
  }

  set defaultPreset(value: DshPermissionPreset) {
    this.preferences.prepare("INSERT OR REPLACE INTO web_settings VALUES ('permissionPreset',?)").run(value);
  }

  runSessionTransaction<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  row(id: string) {
    return this.db.prepare('SELECT * FROM sessions LEFT JOIN document_sessions USING (id) WHERE id=? AND agentId=?')
      .get(id, this.options.agentId) as unknown as Row | undefined;
  }

  list() {
    return this.db.prepare('SELECT id,title,createdAt,updatedAt,status,pinned,pinOrder,filePath,cwd,scheduledTaskId,imPlatform,modelOverride,thinkingLevel,source FROM sessions LEFT JOIN document_sessions USING (id) WHERE agentId=? ORDER BY pinned DESC,pinOrder DESC,updatedAt DESC,sessions.rowid DESC')
      .all(this.options.agentId) as Row[];
  }

  create(id: string, title: string, cwd: string, taskId?: string) {
    insertWebSession(this.db, { id, title, cwd, taskId, permissionPreset: this.defaultPreset, agentId: this.options.agentId });
  }

  prepareScheduledTaskSession(
    options: Parameters<CoworkStore['prepareScheduledTaskSession']>[0], busy: (id: string) => boolean,
  ) {
    const { taskId, title, agentId } = options;
    if (agentId !== this.options.agentId || !taskId) throw new Error(AgentError.InvalidInput);
    const cwd = this.options.resolveCwd?.(options.cwd) ?? this.root;
    if (!this.options.resolveCwd && options.cwd !== this.root) throw new Error(AgentError.InvalidInput);
    return this.runSessionTransaction(() => {
      const existing = this.db.prepare('SELECT id FROM sessions WHERE scheduledTaskId=? AND agentId=?').get(taskId, agentId) as { id: string } | undefined;
      const id = existing?.id ?? randomUUID();
      if (busy(id)) throw new Error(AgentError.Busy);
      if (!existing) this.create(id, title, cwd, taskId);
      else this.db.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(cwd, id);
      this.bindDocument(id, '');
      this.updateSession(id, { status: Status.Running });
      return id;
    });
  }

  // DSH records the scheduler's run ID on the opening user message. A
  // scheduled Cowork conversation accumulates runs even as DSH rotates IDs.
  runMessages(id: string, runId: string) {
    const rows = this.db.prepare(`
      WITH first AS (
        SELECT rowid AS start FROM messages
        WHERE sessionId=@id AND role=@user AND json_extract(metadata, '$.requestId')=@runId
        ORDER BY rowid DESC LIMIT 1
      )
      SELECT id,role AS type,content,timestamp,metadata FROM messages,first
      WHERE sessionId=@id AND messages.rowid >= first.start AND messages.rowid < COALESCE((
        SELECT MIN(rowid) FROM messages WHERE sessionId=@id AND role=@user AND rowid > first.start
      ),9223372036854775807) ORDER BY messages.rowid
    `).all({ id, runId, user: AgentRole.User }) as unknown as MessageRow[];
    return rows.map(decode);
  }

  getScheduledRunSummary(id: string, runId: string) {
    return this.runMessages(id, runId).reverse().find(message =>
      message.type === AgentRole.Assistant && !message.metadata?.isThinking && message.content.trim(),
    )?.content.trim() ?? '';
  }

  setModelOverride(id: string, ref: string) {
    this.db.prepare('UPDATE sessions SET modelOverride=?,updatedAt=? WHERE id=?').run(ref, Date.now(), id);
  }

  bindDocument(id: string, name: string) {
    this.db.prepare('DELETE FROM document_sessions WHERE id=?').run(id);
    if (name) this.db.prepare('INSERT INTO document_sessions(id,filePath) VALUES(?,?)').run(id, name);
  }

  getSession(id: string, limit?: number): DshAdapterSessionRecord | null {
    const row = this.row(id);
    if (!row) return null;
    return {
      id, cwd: row.cwd || this.root, title: row.title, agentId: this.options.agentId, status: row.status, source: row.source,
      imPlatform: row.imPlatform, modelOverride: row.modelOverride, thinkingLevel: row.thinkingLevel,
      goal: advancedFields(this.db, id).goal,
      userQuestionsDisabled: !!row.scheduled || !!row.imPlatform, scheduledTaskId: row.scheduledTaskId ?? (row.scheduled ? id : undefined),
      claudeSessionId: row.nativeId, permissionPreset: parseDshPermissionPreset(row.permissionPreset) ?? this.defaultPreset,
      messages: limit === 0 ? [] : this.messages(id, limit),
    };
  }

  messages(id: string, limit = -1) {
    const rows = this.db.prepare('SELECT id,role AS type,content,timestamp,metadata FROM messages WHERE sessionId=? ORDER BY rowid DESC LIMIT ?')
      .all(id, limit) as unknown as MessageRow[];
    return rows.reverse().map(decode);
  }

  getMessage(id: string, messageId: string) {
    const row = this.db.prepare('SELECT id,role AS type,content,timestamp,metadata FROM messages WHERE sessionId=? AND id=?')
      .get(id, messageId) as unknown as MessageRow | undefined;
    return row ? decode(row) : null;
  }

  getContinuityCapsule(id: string) {
    const entry = this.db.prepare('SELECT capsule_json FROM cowork_session_capsules WHERE session_id=?').get(id) as { capsule_json: string } | undefined;
    return entry ? JSON.parse(entry.capsule_json) as CoworkContinuityCapsule : null;
  }

  getLatestUserMessage(id: string) {
    const row = this.db.prepare('SELECT id,role AS type,content,timestamp,metadata FROM messages WHERE sessionId=? AND role=? ORDER BY rowid DESC LIMIT 1')
      .get(id, AgentRole.User) as unknown as MessageRow | undefined;
    return row ? decode(row) : null;
  }

  addMessage(sessionId: string, value: Omit<CoworkMessage, 'id' | 'timestamp'>, timestamp = Date.now(), options?: { id?: string }) {
    const message = { ...value, id: options?.id ?? randomUUID(), timestamp };
    this.db.prepare('INSERT INTO messages(id,sessionId,role,content,timestamp,metadata) VALUES(?,?,?,?,?,?)')
      .run(message.id, sessionId, message.type, message.content, timestamp, JSON.stringify(message.metadata ?? null));
    return message;
  }

  updateMessageContent(id: string, messageId: string, text: string, metadata?: Record<string, unknown>) {
    const existing = this.getMessage(id, messageId);
    this.db.prepare('UPDATE messages SET content=?,metadata=? WHERE sessionId=? AND id=?')
      .run(text, JSON.stringify({ ...existing?.metadata, ...metadata }), id, messageId);
  }

  deleteMessage(id: string, messageId: string) {
    return this.db.prepare('DELETE FROM messages WHERE sessionId=? AND id=?').run(id, messageId).changes === 1;
  }

  updateSession(id: string, changes: Parameters<DshCoworkStorePort['updateSession']>[1]) {
    if (changes.thinkingLevel !== undefined) this.db.prepare('UPDATE sessions SET thinkingLevel=? WHERE id=?').run(changes.thinkingLevel, id);
    if (changes.modelOverride !== undefined) this.setModelOverride(id, changes.modelOverride ?? '');
    if (changes.goal !== undefined) writeGoal(this.db, id, changes.goal);
    if (changes.permissionPreset !== undefined) {
      this.db.prepare('UPDATE sessions SET permissionPreset=? WHERE id=?').run(changes.permissionPreset, id);
    }
    if (changes.claudeSessionId !== undefined) {
      this.db.prepare('UPDATE sessions SET nativeId=? WHERE id=?').run(changes.claudeSessionId, id);
    }
    this.db.prepare('UPDATE sessions SET status=coalesce(?,status),updatedAt=? WHERE id=?')
      .run(changes.status ?? null, Date.now(), id);
  }
}
