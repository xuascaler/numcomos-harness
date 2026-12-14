import { randomUUID } from 'node:crypto';

import { t } from '../../main/i18n';
import { DshExternalSessionSync, type DshExternalSyncCoworkStorePort } from '../../main/libs/agentEngine/dshExternalSessionSync';
import type { DshRuntimeAdapter } from '../../main/libs/agentEngine/dshRuntimeAdapter';
import type { DshHostManager } from '../../main/libs/dsh/dshHostManager';
import type { DshTypertClient } from '../../main/libs/dsh/dshTypertClient';
import { LocalDshSessionBindingStore } from '../../main/libs/dsh/localDshSessionBindingStore';
import { isPendingMessageEditDshSession, LocalDshSessionDeletions } from '../../main/libs/dsh/localDshSessionDeletions';
import { AgentId } from '../../shared/agent/constants';
import { CoworkSessionSource as Source } from '../../shared/cowork/constants';
import { DSH_SESSION_ID_PREFIX, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { insertWebSession, type SessionStore } from './store';

type Notify = (agentId: string, sessionId: string) => void;
type ExternalRow = NonNullable<ReturnType<DshExternalSyncCoworkStorePort['getSession']>>;
type NativeOwner = Pick<ExternalRow, 'id' | 'agentId' | 'cwd'> & {
  imPlatform?: string | null; scheduled: number; permissionPreset?: string | null;
};
const RECONCILE_INTERVAL_MS = 5_000;

// The web database has an Agent-scoped sessions table, plus the original
// cowork_sessions projection. DSH events come from one host, independently of
// which Agents have been opened, so expose a host-wide port only to the sync.
function connect(store: SessionStore, host: DshHostManager, adapters: Map<string, DshRuntimeAdapter>, notify?: Notify) {
  const { db, options } = store;
  const bindings = new LocalDshSessionBindingStore(db);
  const deletions = new LocalDshSessionDeletions(db);

  // Desktop backfill queries a physical cowork_messages table. The local web
  // projection is a TEMP VIEW, so seed its exact same watermark from messages.
  db.prepare(`INSERT OR IGNORE INTO local_dsh_session_bindings
    (cowork_session_id,dsh_session_id,synced_seq,origin,updated_at)
    SELECT id,substr(nativeId,@start),coalesce((
      SELECT max(CAST(json_extract(metadata,'$.seq') AS INTEGER)) FROM messages
      WHERE sessionId=s.id AND json_valid(metadata)
        AND coalesce(json_extract(metadata,'$.dshSessionId'),s.nativeId) IN (s.nativeId,substr(s.nativeId,@start))
    ),-1),coalesce(source,CASE WHEN scheduled THEN @scheduled WHEN imPlatform IS NOT NULL THEN @im ELSE @desktop END),updatedAt
    FROM sessions s WHERE nativeId GLOB @pattern AND NOT EXISTS (
      SELECT 1 FROM local_dsh_session_bindings b WHERE b.cowork_session_id=s.id
    )`).run({
    start: DSH_SESSION_ID_PREFIX.length + 1, pattern: DSH_SESSION_ID_PREFIX + '?*',
    scheduled: Source.Scheduled, im: Source.Im, desktop: Source.Desktop,
  });
  // Older web builds retained the journal ID on each local message when an
  // edit, reset or scheduled run replaced the session's native binding.
  // Keep a retained-journal receipt even after the original chat is deleted.
  // As in LocalDshSessionDeletions.retainJournal, never delete files here.
  db.prepare(`INSERT OR IGNORE INTO local_dsh_session_deletions(dsh_session_id,files_pending)
    SELECT substr(json_extract(metadata,'$.dshSessionId'),@start),0
    FROM messages WHERE json_valid(metadata) AND json_extract(metadata,'$.dshSessionId') GLOB @pattern
    EXCEPT SELECT substr(nativeId,@start),0 FROM sessions WHERE nativeId GLOB @pattern`).run({
    start: DSH_SESSION_ID_PREFIX.length + 1, pattern: DSH_SESSION_ID_PREFIX + '?*',
  });

  const nativeRow = (id: string) => db.prepare(
    'SELECT id,agentId,cwd,permissionPreset,imPlatform,scheduled FROM sessions WHERE nativeId=?',
  ).get(DSH_SESSION_ID_PREFIX + id) as NativeOwner | undefined;
  const eligible = (row: NativeOwner) => !row.imPlatform && !row.scheduled
    && (options.listAgents?.().some(agent => agent.id === row.agentId && agent.enabled) ?? row.agentId === options.agentId);
  const directoryFor = (agentId: string = AgentId.Main) => {
    try { return options.workingDirectoryFor?.(agentId) ?? store.root; }
    catch {
      // A temporarily unmounted directory must not redirect the chat into a
      // different Agent's workspace or throw from the DSH event listener.
      return options.listAgents?.().find(agent => agent.id === agentId)?.workingDirectory || store.root;
    }
  };
  const validated = (cwd: string) => {
    try { return options.resolveCwd?.(cwd) ?? (cwd === store.root ? cwd : undefined); }
    catch { return undefined; }
  };
  const owner = (id: string) => (db.prepare('SELECT agentId FROM sessions WHERE id=?').get(id) as { agentId: string } | undefined)?.agentId;
  const changed = (id: string) => {
    if (!notify || !db.open) return;
    const agentId = owner(id);
    if (agentId) notify(agentId, id);
  };
  const port: DshExternalSyncCoworkStorePort = {
    getSession: id => db.prepare(`SELECT s.id,s.title,s.nativeId AS claudeSessionId,s.status,s.cwd,s.agentId,s.source,
      a.parentSessionId,a.forkedAt FROM sessions s LEFT JOIN web_advanced_sessions a ON a.id=s.id WHERE s.id=?`)
      .get(id) as ExternalRow | undefined,
    getSessionIdByClaudeSessionId: nativeId =>
      (db.prepare('SELECT id FROM sessions WHERE nativeId=?').get(nativeId) as { id: string } | undefined)?.id ?? null,
    createSession: (title, cwd, _prompt, _mode, _skills, agentId, _model, details) => {
      const id = randomUUID();
      const profile = options.listAgents ? agentId ?? AgentId.Main : options.agentId;
      // History remains readable for an unavailable volume. Tool approval
      // and a local continuation each revalidate the actual working directory.
      const directory = validated(cwd) ?? cwd;
      store.runSessionTransaction(() => insertWebSession(db, {
        id, title, cwd: directory, agentId: profile, permissionPreset: store.defaultPreset,
        source: details?.source, updatedAt: details?.updatedAt,
      }));
      return { id, title, cwd: directory, agentId: profile };
    },
    addMessage: (id, value, timestamp, details) => {
      const message = store.addMessage(id, value, timestamp, details);
      db.prepare('UPDATE sessions SET updatedAt=max(updatedAt,?) WHERE id=?').run(message.timestamp, id);
      return message;
    },
    updateMessageContent: store.updateMessageContent.bind(store),
    updateSession: (id, updates, settings) => {
      db.prepare(`UPDATE sessions SET title=coalesce(?,title),status=coalesce(?,status),
        nativeId=CASE WHEN ? THEN ? ELSE nativeId END,updatedAt=coalesce(?,updatedAt) WHERE id=?`)
        .run(updates.title ?? null, updates.status ?? null, Number(updates.claudeSessionId !== undefined),
          updates.claudeSessionId ?? null, settings?.touchUpdatedAt === false ? null : Date.now(), id);
    },
    hasStoredMessage: id => !!db.prepare('SELECT 1 FROM messages WHERE id=?').get(id),
    getMaxMessageTimestamp: id => (db.prepare('SELECT max(timestamp) AS ts FROM messages WHERE sessionId=?')
      .get(id) as { ts: number | null }).ts,
    listAgents: options.listAgents,
    suppressLegacyDshReimport: (nativeId, ids, id) => {
      if (id || !deletions.hasDetachedJournalMessages(nativeId, ids, id)) return false;
      deletions.retainJournal(nativeId, id);
      return true;
    },
  };
  const sync = new DshExternalSessionSync({
    coworkStore: port, bindingStore: bindings,
    getDefaultCwd: directoryFor,
    getDefaultTitle: () => t('dshExternalSessionDefaultTitle'),
    cleanDeletedSessionFiles: () => deletions.cleanFiles(id => host.deleteSessionFiles(id)),
    runtimeBridge: {
      isLocallyActiveTurn: id => adapters.get(owner(id) ?? '')?.isLocallyActiveTurn(id) ?? false,
      isInternalDshSession: id => {
        if (!db.open) return true;
        const row = nativeRow(id);
        if (row ? !eligible(row) : deletions.has(id)) return true;
        for (const adapter of adapters.values()) if (adapter.isInternalDshSession(id)) return true;
        return isPendingMessageEditDshSession(db, id)
          || !!db.prepare('SELECT 1 FROM cowork_side_chats WHERE dsh_session_id=?').get(id)
          || !!db.prepare('SELECT 1 FROM dsh_subagent_agent_bindings WHERE child_session_id=?').get(id)
          || !!db.prepare(`SELECT 1 FROM cowork_message_versions WHERE active=0 AND json_valid(snapshot_json)
            AND json_extract(snapshot_json,'$.storedSessionId')=?`).get(DSH_SESSION_ID_PREFIX + id);
      },
      registerDshSessionMapping: (nativeId, id) => adapters.get(owner(id) ?? '')?.registerDshSessionMapping(nativeId, id),
      // Passive turns are persisted by DSH, not submitted through a browser
      // socket. Publish invalidations, never a second assistant message.
      emitMessage: changed, emitMessageUpdate: changed, emitSessionStatus: changed, emitComplete: changed,
      emitError: changed, emitExternalRunTerminated: changed, notifySessionsChanged: ids => ids.forEach(changed),
      deleteSessionFiles: id => host.deleteSessionFiles(id),
    },
  });
  store.retain();
  return { host, store, sync, bindings, deletions, nativeRow, eligible, validated };
}

export class WebExternalSessions {
  private readonly adapters = new Map<string, DshRuntimeAdapter>();
  private readonly lastRead = new Map<string, number>();
  private state?: ReturnType<typeof connect>;
  private client?: DshTypertClient;

  constructor(private readonly notify?: Notify) {}

  register(store: SessionStore, adapter: DshRuntimeAdapter, host: DshHostManager) {
    this.state ??= connect(store, host, this.adapters, this.notify);
    this.adapters.set(store.options.agentId, adapter);
    if (this.client) adapter.setExternalSessionSync(this.state.sync);
  }

  unregister(adapter: DshRuntimeAdapter) {
    adapter.setExternalSessionSync(null);
    for (const [agent, current] of this.adapters) if (current === adapter) this.adapters.delete(agent);
    if (this.adapters.size || !this.state) return;
    this.state.sync.dispose();
    this.state.store.close();
    this.state = undefined;
    this.client = undefined;
    this.lastRead.clear();
  }

  attach() {
    const state = this.state;
    if (!state?.host.isReady()) return;
    const client = state.host.getClient();
    if (this.client === client || typeof client.listSessions !== 'function' || typeof client.on !== 'function') return;
    if (!this.client) for (const adapter of this.adapters.values()) adapter.setExternalSessionSync(state.sync);
    this.client = client;
    state.sync.attachClient(client);
  }

  isFollowing(id: string) {
    return this.state?.sync.hasActivePassiveFollowForCoworkSession(id) ?? false;
  }

  lookup(sessionId?: string) {
    if (!sessionId || !this.state) return;
    const row = this.state.nativeRow(sessionId);
    if (!row || !this.state.eligible(row)) return;
    const cwd = this.state.validated(row.cwd);
    if (!cwd) return;
    return { id: row.id, agentId: row.agentId, cwd, permissionPreset: parseDshPermissionPreset(row.permissionPreset) ?? this.state.store.defaultPreset };
  }

  async reconcile(id: string) {
    if (!this.client || !this.state || this.isFollowing(id)) return;
    const now = Date.now();
    if (now - (this.lastRead.get(id) ?? 0) < RECONCILE_INTERVAL_MS) return;
    this.lastRead.set(id, now);
    await this.state.sync.reconcileByCoworkSessionId(id);
  }

  async stop(id: string): Promise<boolean> {
    const state = this.state;
    if (!state?.host.isReady() || !this.isFollowing(id)) return false;
    const nativeId = state.bindings.getByCoworkSessionId(id)?.dshSessionId;
    if (!nativeId || !state.sync.hasActivePassiveFollow(nativeId)) return false;
    const row = this.lookup(nativeId);
    if (row?.id !== id || this.adapters.get(row.agentId)?.isLocallyActiveTurn(id)) return false;
    // Let the native follow stream deliver turn/end, including the final
    // messages. A cancellation acknowledgement alone is not an idle turn.
    try { return (await state.host.getClient().cancelSession(nativeId)).accepted; }
    catch { return false; }
  }

  rename(id: string, title: string) {
    const state = this.state;
    if (!state?.host.isReady() || !title.trim()) return;
    const nativeId = state.bindings.getByCoworkSessionId(id)?.dshSessionId;
    if (!nativeId || !this.lookup(nativeId)) return;
    void state.sync.syncLocalTitle(id, nativeId, () => state.host.getClient().renameSession(nativeId, title.trim()))
      .catch(() => console.warn('[WebAgent] External title sync unavailable'));
  }

  remove(id: string) {
    if (!this.state) throw new Error('Session database closed');
    const { store, sync, deletions } = this.state;
    store.runSessionTransaction(() => {
      deletions.record([id]);
      store.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    });
    this.lastRead.delete(id);
    sync.handleCoworkSessionDeleted(id);
  }
}
