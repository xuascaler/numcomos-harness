import { randomUUID } from 'node:crypto';

import yazl from 'yazl';

import { CoworkSystemMessageKind } from '../../common/coworkSystemMessages';
import type { CoworkMessage, CoworkSession } from '../../main/coworkStore';
import { buildCoworkContinuityCapsule, ContinuityCapsuleSource } from '../../main/libs/agentEngine/coworkContinuityCapsule';
import { buildIncreasedForkTitle } from '../../main/libs/coworkForkTitle';
import { deriveForkToolUseId } from '../../main/libs/coworkForkToolUseIds';
import { buildSessionDiagnosticsArchiveEntries, buildSessionDiagnosticsDefaultFileName } from '../../main/sessionDiagnostics/archive';
import type { CoworkSessionDiagnosticsData } from '../../main/sessionDiagnostics/types';
import { CoworkForkMode, CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { AgentError, AgentRole } from './constants';
import type { Harness } from './harness';
import type { SessionStore } from './store';

function copyMetadata(message: CoworkMessage, ids: Map<string, string>, forkId: string) {
  if (!message.metadata) return undefined;
  const metadata = { ...message.metadata };
  if (message.type === AgentRole.Assistant && metadata.isStreaming) metadata.isFinal = true;
  for (const key of ['toolUseId', 'toolCallId'] as const) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) metadata[key] = deriveForkToolUseId(forkId, value);
    else delete metadata[key];
  }
  if (message.type === AgentRole.User && metadata.remoteCommandId) metadata.isForkedRemoteUserMessage = true;
  for (const key of ['isStreaming', 'mediaStatusDetails', 'pendingApproval', 'requestId', 'runId', 'remoteRunId', 'remoteCommandId',
    'turnToken', 'openClawRunId', 'openClawSessionKey', 'messageVersion', 'submissionOwner', 'webAccepted']) delete metadata[key];
  if (Array.isArray(metadata.selectedTextSnippets)) {
    metadata.selectedTextSnippets = metadata.selectedTextSnippets.map(item => {
      const ref = item.sourceMessageId && ids.get(item.sourceMessageId);
      return ref ? { ...item, sourceMessageId: ref, sourceId: ref } : item;
    });
  }
  return metadata;
}

export async function forkHistory(
  store: SessionStore, adapter: Harness['adapter'], sessionId: string, boundary: string | null, title: string, check: () => void,
) {
  const source = store.getSession(sessionId, 0);
  if (!source) throw new Error(AgentError.NotFound);
  const target = boundary ? store.getMessage(sessionId, boundary) : null;
  if (boundary && !target) throw new Error(AgentError.InvalidInput);
  const selected = target?.metadata;
  const atSeq = selected?.dshSessionId && selected.dshSessionId === source.claudeSessionId ? selected.seq : undefined;
  // Match desktop: an inherited boundary must never copy a later DSH turn.
  // DSH can rebuild its context from the saved prefix when the log is gone.
  const fork = source.claudeSessionId && (!boundary || atSeq !== undefined)
    ? await adapter.forkDshSession(sessionId, atSeq, check).catch((): null => null) : null;
  try {
    check();
    return copyHistory(store, sessionId, boundary, title, fork?.storedSessionId ?? null).id;
  } catch (error) {
    await fork?.discard?.().catch(() => {});
    throw error;
  }
}

export function copyHistory(
  store: SessionStore, sessionId: string, boundary: string | null, title: string, nativeId: string | null,
): CoworkSession {
  const source = store.getSession(sessionId);
  if (!source || source.status === Status.Running) throw new Error(AgentError.Busy);
  const index = boundary ? source.messages.findIndex(message => message.id === boundary) : source.messages.length - 1;
  if (boundary && index < 0) throw new Error(AgentError.InvalidInput);
  const messages = source.messages.slice(0, index + 1).filter(message =>
    message.metadata?.kind !== CoworkSystemMessageKind.ForkCompactionSummary
    && (message.type !== AgentRole.Assistant || !message.metadata?.isStreaming || (message.id === boundary && message.content.trim())),
  );
  const id = randomUUID();
  const ids = new Map(messages.map(message => [message.id, randomUUID()]));
  store.runSessionTransaction(() => {
    const name = title || buildIncreasedForkTitle(source.title, new Set(store.list().map(item => item.title)));
    store.create(id, name, source.cwd);
    if (source.modelOverride) store.setModelOverride(id, source.modelOverride);
    store.updateSession(id, { permissionPreset: source.permissionPreset ?? undefined, claudeSessionId: nativeId, thinkingLevel: store.row(sessionId)?.thinkingLevel });
    store.db.prepare('INSERT INTO web_advanced_sessions(id,parentSessionId,forkedAt,forkedFromMessageId) VALUES(?,?,?,?)')
      .run(id, sessionId, Date.now(), boundary);
    for (const item of messages) {
      store.addMessage(id, { type: item.type, content: item.content, metadata: copyMetadata(item, ids, id) },
        item.timestamp, { id: ids.get(item.id) });
    }
    const capsule = buildCoworkContinuityCapsule({
      sessionId: id, messages, source: ContinuityCapsuleSource.Fork, sourceMessageId: boundary ? ids.get(boundary) : undefined,
    });
    store.db.prepare('INSERT INTO cowork_session_capsules VALUES(?,?,?,?,?,?,?)')
      .run(id, capsule.version, capsule.revision, JSON.stringify(capsule), capsule.updatedAt, capsule.lastSource, capsule.lastCompactedAt ?? null);
  });
  const row = store.row(id)!;
  return {
    id, title: row.title, claudeSessionId: nativeId, scheduledTaskId: null, status: Status.Idle, pinned: false,
    cwd: row.cwd, systemPrompt: source.systemPrompt ?? '', modelOverride: source.modelOverride ?? '', executionMode: 'local',
    permissionPreset: source.permissionPreset, activeSkillIds: [], agentId: store.options.agentId,
    messages: store.messages(id), messagesOffset: 0, totalMessages: messages.length,
    parentSessionId: sessionId, forkedFromMessageId: boundary, forkedAt: row.createdAt,
    forkMode: CoworkForkMode.Conversation, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

/** Explicit local download only. The desktop ZIP contains the selected
 * conversation, including tool inputs and outputs, but no provider settings. */
export function diagnostics(store: SessionStore, id: string) {
  const { db } = store;
  const row = store.row(id);
  if (!row) throw new Error(AgentError.NotFound);
  const agent = store.options.getAgent?.() ?? store.options.agent;
  const session = db.prepare(`
    SELECT id,title,nativeId AS claude_session_id,status,pinned,pinOrder AS pin_order,cwd,? AS system_prompt,
      modelOverride AS model_override,'local' AS execution_mode,parentSessionId AS parent_session_id,
      forkedFromMessageId AS forked_from_message_id,forkedAt AS forked_at,
      CASE WHEN parentSessionId IS NULL THEN NULL ELSE ? END AS fork_mode,
      NULL AS fork_workspace_path,NULL AS fork_git_branch,NULL AS fork_git_base_ref,
      goal AS goal_json,NULL AS active_skill_ids,? AS agent_id,createdAt AS created_at,updatedAt AS updated_at
    FROM sessions LEFT JOIN web_advanced_sessions USING (id) WHERE id=?
  `).get(agent?.systemPrompt ?? null, CoworkForkMode.Conversation, store.options.agentId, id) as CoworkSessionDiagnosticsData['session'];
  const profile = store.options.listAgents?.().find(item => item.id === store.options.agentId);
  const data: CoworkSessionDiagnosticsData = {
    session,
    messages: db.prepare('SELECT id,session_id,type,content,metadata,created_at,sequence FROM cowork_messages WHERE session_id=? ORDER BY sequence')
      .all(id) as CoworkSessionDiagnosticsData['messages'],
    capsule: db.prepare('SELECT * FROM cowork_session_capsules WHERE session_id=?').get(id) as CoworkSessionDiagnosticsData['capsule'] ?? null,
    agent: profile ? {
      id: profile.id, name: profile.name, model: profile.model, source: profile.source, presetId: profile.presetId,
      enabled: profile.enabled, isDefault: profile.isDefault, createdAt: profile.createdAt, updatedAt: profile.updatedAt,
    } : null,
  };
  const entries = buildSessionDiagnosticsArchiveEntries({
    data, appVersion: process.env.npm_package_version || 'web', exportedAt: new Date().toISOString(),
  });
  const name = buildSessionDiagnosticsDefaultFileName({ sessionId: id, title: row.title });
  const zip = new yazl.ZipFile();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      zip.outputStream.on('data', chunk => controller.enqueue(chunk));
      zip.outputStream.on('end', () => { if (!cancelled) controller.close(); });
      zip.outputStream.on('error', error => controller.error(error));
      zip.on('error', error => controller.error(error));
      for (const entry of entries) zip.addBuffer(Buffer.from(entry.content), entry.archiveName);
      zip.end();
    },
    cancel() { cancelled = true; zip.outputStream.removeAllListeners('data'); },
  });
  return new Response(stream, { headers: {
    'content-type': 'application/zip', 'cache-control': 'no-store', 'x-archive-name': encodeURIComponent(name),
  } });
}
