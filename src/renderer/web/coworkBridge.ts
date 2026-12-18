import { COWORK_TEMP_SESSION_ID_PREFIX, CoworkSessionStatusValue as Status, CoworkSubmissionReceiptState as Receipt } from '@shared/cowork/constants';
import { type CoworkSteerRequest, type CoworkSteerResponse, CoworkSteerStatus } from '@shared/cowork/steer';
import { LocalNotice, LocalSocket } from '@shared/localWeb/constants';

import { DSH_AGENT_RULES_TOOL, DSH_SKILL_INSTALL_TOOL, type DshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { AgentError, AgentEvent as EventKind, type AgentMessage, AgentRole, AgentRoute, type AgentSession, type AgentSessionSummary } from '../../web/agent/constants';
import type { CoworkContinueOptions, CoworkMessage, CoworkPermissionResponse, CoworkSession, CoworkSessionResult, CoworkStartOptions } from '../types/cowork';
import { advancedBridge, relayAdvanced } from './advanced';
import { imageExports } from './advancedImage';
import { notices } from './advancedNotifications';
import { advancedSessions } from './advancedSessions';
import { notifyAgentsChanged } from './agents';
import { listAgents } from './agents';
import { agentCwd, apiJson, defaultDirectory, getAgentId, postJson } from './api';
import { claimSession, isWatching, lookupSubmission, observeSession, type RecoveredChange, recoveredChanges, recoverSubmission, snapshotText } from './chatRecovery';
import { openEcosystemView } from './dshView';
import { enterprise } from './enterpriseHost';
import { errorMessage, t } from './files';
import { imSessionEvents } from './imSessions';
import { socketUrl } from './managed';
import { memory, memoryEnabled, setMemoryEnabled } from './memory';
import { webSessionRef } from './modelStore';
import type { AgentEvent, Catalog } from './protocol';
import { createSessionTools } from './sessionTools';
import { notifySkillsChanged } from './skills';
import { subagents } from './subagents';
import { captureOfficeTarget, executeOfficeRequest } from './workspace';

const origins = new Map<string, string>();
const remoteSessions = new Set<string>();
const owner = (id: string) => origins.get(id) ?? getAgentId();
const approvals = new Map<string, string>();
const success = { success: true };
const fail = (error: unknown) => ({ success: false, error: errorMessage(error) });

function channel() {
  const listeners = new Set<(value: unknown) => void>();
  return {
    subscribe(listener: (value: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(value: unknown) { for (const fn of listeners) fn(value); },
  };
}
const accepted = channel();
const message = channel();
const update = channel();
const complete = channel();
const failed = channel();
const permission = channel();
const dismiss = channel();
const status = channel();
const connection = channel();
export function restoredStream() {
  let content = '';
  return (sessionId: string, evt: AgentEvent) => {
    if (evt.type === EventKind.Delta) {
      const first = !content;
      content += evt.text;
      if (first) message.send({ sessionId, message: {
        id: evt.messageId, type: AgentRole.Assistant, timestamp: Date.now(), content,
      } });
      else update.send({ sessionId, messageId: evt.messageId, content });
    } else if (evt.type === EventKind.Done) complete.send({ sessionId });
    else if (evt.type === EventKind.Error) {
      if (evt.error === AgentError.Cancelled) status.send({ sessionId, status: Status.Idle });
      else failed.send({ sessionId, error: errorMessage(new Error(evt.error)) });
    }
  };
}
complete.subscribe(value => { void notices.show((value as { sessionId: string }).sessionId); });
status.subscribe(value => {
  const event = value as { sessionId: string; status: string };
  if (event.status === Status.Completed) void notices.show(event.sessionId);
});
permission.subscribe(value => {
  const event = value as ReturnType<typeof pending>;
  void notices.show(event.sessionId, event.request);
});
dismiss.subscribe(value => notices.close((value as { requestId: string }).requestId));

function summary(row: AgentSessionSummary, agentId: string) {
  origins.set(row.id, agentId);
  if (row.imPlatform) remoteSessions.add(row.id);
  else remoteSessions.delete(row.id);
  return {
    ...row, agentId, scheduledTaskId: row.scheduledTaskId ?? null, cwd: row.cwd || agentCwd(agentId), pinned: !!row.pinned,
    status: row.running ? Status.Running : row.status ?? Status.Completed, createdAt: row.createdAt ?? row.updatedAt,
  };
}
function displayContent(item: AgentMessage) {
  return item.role === AgentRole.System && item.metadata?.kind === LocalNotice.Interrupted
    ? t('webSessionInterrupted') : item.content;
}
function session(row: AgentSession & { messagesOffset?: number; totalMessages?: number }, agentId: string): CoworkSession {
  return {
    ...summary(row, agentId), claudeSessionId: row.claudeSessionId ?? null, modelOverride: row.modelOverride ?? '', thinkingLevel: row.thinkingLevel || '', executionMode: 'local', activeSkillIds: [],
    systemPrompt: '', messagesOffset: row.messagesOffset ?? 0, totalMessages: row.totalMessages ?? row.messages.length,
    messages: row.messages.map((m, index) => ({
      id: m.messageId ?? row.id + '-' + index, type: m.role, timestamp: m.timestamp ?? row.updatedAt, content: displayContent(m), metadata: m.metadata,
    })),
  };
}
async function listSessions({ agentId, limit = 100, offset = 0 }: { agentId?: string; limit?: number; offset?: number } = {}) {
  const ids = agentId ? [agentId] : (await listAgents()).filter(a => a.enabled).map(a => a.id);
  const data = await Promise.all(ids.map(async id => {
    const catalog = await apiJson<Catalog>(AgentRoute.Sessions, {}, id);
    return catalog.sessions.map(s => summary(s, id));
  }));
  const all = data.flat().sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.pinOrder ?? -1) - (a.pinOrder ?? -1) || b.updatedAt - a.updatedAt);
  return { ...success, sessions: all.slice(offset, offset + limit), hasMore: all.length > offset + limit };
}
function pending(sessionId: string, event: NonNullable<AgentSession['approval']>) {
  approvals.set(event.id, sessionId);
  return { sessionId, request: { sessionId, requestId: event.id, toolName: event.tool, toolInput: event.toolInput ?? { detail: event.detail },
    toolUseId: event.toolUseId, approval: event.approval } };
}
export async function getScheduledSession(id: string, runId: string, agentId: string): Promise<CoworkSessionResult> {
  const path = AgentRoute.Session(id) + (runId && !enterprise ? '?' + new URLSearchParams({ runId }) : '');
  const row = await apiJson<AgentSession>(path, {}, agentId);
  return { ...success, session: session(row, agentId) };
}

function relaySnapshot({ row, added, updated }: RecoveredChange) {
  const sessionId = row.id;
  relayAdvanced(sessionId, row);
  for (const item of added) {
    message.send({ sessionId, message: { id: item.messageId, type: item.role, timestamp: item.timestamp,
      content: displayContent(item), metadata: item.metadata } });
  }
  for (const item of updated) {
    update.send({ sessionId, messageId: item.messageId, content: displayContent(item), metadata: item.metadata });
  }
  for (const [requestId, key] of approvals) {
    if (key !== sessionId || row.approval?.id === requestId) continue;
    dismiss.send({ requestId });
    approvals.delete(requestId);
  }
  if (row.approval && !approvals.has(row.approval.id)) permission.send(pending(sessionId, row.approval));
}

function restoreLiveSession(row: AgentSession, agent: string) {
  if (!row.running || isWatching(row.id)) return;
  const sessionId = row.id;
  const watching = claimSession(sessionId);
  const seen = new Map<string, string>();
  recoveredChanges(row, seen);
  void observeSession(agent, sessionId, watching, seen, change => {
    relaySnapshot(change);
    if (!change.row.running) {
      watching.release();
      status.send({ sessionId, status: change.row.status ?? Status.Completed });
    }
  }, undefined, 800).catch(error => {
    if (!watching.current()) return;
    watching.release();
    failed.send({ sessionId, error: errorMessage(error) });
  });
}

async function getSession(id: string, restoreApproval = true) {
  const agent = owner(id);
  const row = await apiJson<AgentSession>(AgentRoute.Session(id), {}, agent);
  if (restoreApproval && !enterprise) restoreLiveSession(row, agent);
  if (restoreApproval && row.approval) permission.send(pending(id, row.approval));
  return { ...success, session: session(row, agent) };
}

function start(options: CoworkStartOptions & Partial<CoworkContinueOptions>): Promise<CoworkSessionResult> {
  const agentId = options.sessionId ? owner(options.sessionId) : options.agentId || getAgentId();
  const cwd = options.cwd || agentCwd(agentId);
  const paths = options.stagedAttachments?.map(file => file.sourceLocalPath ?? file.name) ?? [];
  const prompt = [options.prompt, ...paths.filter(path => !options.prompt.includes(path))].join('\n');
  const model = webSessionRef(options.modelOverride || '');
  const office = captureOfficeTarget(agentId, cwd, options.sessionId);
  const submissionId = options.retryMessageId ?? options.submissionId ?? crypto.randomUUID();
  const input = {
    title: options.title, imageAttachments: options.imageAttachments, selectedTextSnippets: options.selectedTextSnippets,
    kitIds: options.kitIds, kitReferences: options.kitReferences,
    systemPrompt: options.systemPrompt, thinkingLevel: options.thinkingLevel, message: prompt, submissionId, retryMessageId: options.retryMessageId, model, cwd, activeSkillIds: options.activeSkillIds, sessionId: options.sessionId, filePath: office?.relative };
  return new Promise(resolve => {
    const host = enterprise;
    const ws = host ? undefined : new WebSocket(socketUrl(LocalSocket.Path), LocalSocket.Protocol);
    let sessionId = '';
    let finished = false;
    let refreshSkills = false;
    let refreshAgents = false;
    let hydrated = false;
    let watching: ReturnType<typeof claimSession> | undefined;
    let recovering = false;
    let firstMessageId = submissionId;
    const seen = new Map<string, string>();
    let content = '';
    let messageId: string = crypto.randomUUID();
    const finish = (failure?: string | Error) => {
      if (finished) return;
      finished = true;
      const error = typeof failure === 'string' ? new Error(failure) : failure;
      if (refreshSkills) notifySkillsChanged();
      if (refreshAgents) notifyAgentsChanged();
      if (watching && !watching.current()) {
        if (!hydrated) resolve(fail(new Error(AgentError.Cancelled)));
        ws?.close();
        return;
      }
      watching?.release();
      for (const [requestId, id] of approvals) {
        if (id !== sessionId) continue;
        approvals.delete(requestId);
        dismiss.send({ requestId });
      }
      if (!hydrated) resolve(fail(error));
      else if (error?.message === AgentError.Cancelled) status.send({ sessionId, status: Status.Idle });
      else if (error) failed.send({ sessionId, error: errorMessage(error) });
      else complete.send({ sessionId });
      ws?.close();
    };
    if (ws) ws.onopen = () => ws.send(JSON.stringify({ agentId, input }));
    const recover = async (terminalError: AgentError) => {
      if (finished || recovering) return;
      recovering = true;
      // Once admitted, the original turn may still be working. Observe its
      // transcript directly, without another submission or a receipt lookup.
      if (!sessionId) {
        const receipt = await recoverSubmission(agentId, submissionId, options.sessionId);
        if (!receipt.sessionId || !receipt.message || (options.sessionId && receipt.sessionId !== options.sessionId)) {
          return finish(AgentError.Network);
        }
        if (isWatching(receipt.sessionId)) return finish(AgentError.Cancelled);
        sessionId = receipt.sessionId;
        firstMessageId = receipt.message.id;
        if (receipt.state === Receipt.Accepted) accepted.send({ sessionId, requestId: receipt.message.metadata?.requestId });
      }
      watching ??= claimSession(sessionId);
      await observeSession(agentId, sessionId, watching, seen, change => {
        if (!hydrated) {
          resolve({ ...success, session: session(change.row, agentId) });
          hydrated = true;
          if (!options.sessionId) change.added = [];
        }
        relaySnapshot(change);
        if (!change.row.running) {
          const fault = change.row.status === Status.Error ? terminalError : undefined;
          finish(change.row.status === Status.Idle ? AgentError.Cancelled : fault);
        }
      }, firstMessageId);
      if (!watching.current()) finish(AgentError.Cancelled);
    };
    const disconnected = (terminalError: AgentError) => {
      void recover(terminalError).catch(error => finish(error instanceof Error ? error : AgentError.Network));
    };
    const receive = async (evt: AgentEvent) => {
      if (finished || recovering) return;
      if (evt.type === EventKind.Session) {
        if (sessionId || !evt.id || (options.sessionId && evt.id !== options.sessionId)) return finish(AgentError.Network);
        sessionId = evt.id;
        firstMessageId = evt.messageId ?? submissionId;
        watching = claimSession(sessionId);
        const now = Date.now();
        const row = session({ id: evt.id, title: evt.title, cwd: evt.cwd || cwd, running: true, updatedAt: now,
          messages: [{ role: AgentRole.User, messageId: firstMessageId, content: options.prompt, timestamp: now }] }, agentId);
        row.messages[0].metadata = { requestId: evt.requestId };
        seen.set(row.messages[0].id, prompt.trim());
        hydrated = true;
        resolve({ ...success, session: row });
        if (options.sessionId) {
          if (evt.retry) update.send({ sessionId, messageId: row.messages[0].id, content: options.prompt,
            metadata: { ...row.messages[0].metadata, dshDelivery: null } });
          else message.send({ sessionId, message: row.messages[0] });
        }
      } else if (evt.type === EventKind.Accepted) {
        accepted.send({ sessionId, requestId: evt.requestId });
      } else if (evt.type === EventKind.Delivery || evt.type === EventKind.UserMessage) {
        const item = evt.message;
        if (item.messageId) seen.set(item.messageId, snapshotText(item));
        if (evt.type === EventKind.Delivery) {
          update.send({ sessionId, messageId: item.messageId, content: item.content, metadata: item.metadata });
        } else {
          message.send({ sessionId, message: { id: item.messageId, type: item.role, content: item.content,
            timestamp: item.timestamp ?? Date.now(), metadata: item.metadata } });
          messageId = crypto.randomUUID();
          content = '';
        }
      } else if (evt.type === EventKind.Delta) {
        if (evt.messageId && messageId !== evt.messageId) {
          messageId = evt.messageId;
          content = '';
        }
        const first = !content;
        content += evt.text;
        seen.set(messageId, content);
        if (first) {
          const item: CoworkMessage = { id: messageId, type: AgentRole.Assistant, timestamp: Date.now(), content };
          message.send({ sessionId, message: item });
        } else update.send({ sessionId, messageId, content });
      } else if (evt.type === EventKind.Advanced) {
        relayAdvanced(sessionId, evt);
      } else if (evt.type === EventKind.Connection) {
        connection.send(undefined);
      } else if (evt.type === EventKind.Tool) {
        if (evt.tool === DSH_AGENT_RULES_TOOL) refreshAgents = true;
        if (evt.tool === DSH_SKILL_INSTALL_TOOL) refreshSkills = true;
        const item = evt.message;
        if (item?.messageId && seen.has(item.messageId)) {
          seen.set(item.messageId, item.content);
          update.send({ sessionId, messageId: item.messageId, content: item.content, metadata: item.metadata });
          return;
        }
        if (item?.messageId) seen.set(item.messageId, item.content);
        message.send({ sessionId, message: { id: item?.messageId ?? crypto.randomUUID(), type: item?.role ?? AgentRole.ToolUse,
          timestamp: item?.timestamp ?? Date.now(), content: item?.content ?? evt.detail, metadata: item?.metadata ?? { toolName: evt.tool } } });
        messageId = crypto.randomUUID();
        content = '';
      } else if (evt.type === EventKind.Approval) {
        permission.send(pending(sessionId, evt));
      } else if (evt.type === EventKind.Office) {
        try {
          const result = await executeOfficeRequest(office, sessionId, evt.filePath, evt.request);
          await apiJson(AgentRoute.Office(sessionId), postJson({ requestId: evt.request.requestId, result }), agentId);
        } catch { finish(AgentError.OfficeTimeout); }
      } else if (evt.type === EventKind.Done) finish();
      else if (evt.type === EventKind.Error) {
        if (evt.error === AgentError.Network) disconnected(AgentError.Network);
        else finish(evt.error);
      }
    };
    if (ws) {
      ws.onclose = ws.onerror = () => disconnected(AgentError.Provider);
      ws.onmessage = ({ data }) => receive(JSON.parse(data));
    } else if (host) {
      void import('./enterpriseChat').then(({ submit }) => submit(host, input, receive))
        .catch(() => finish(AgentError.Network));
    }
  });
}

async function submitSteer({ sessionId, text, clientSteerId }: CoworkSteerRequest): Promise<CoworkSteerResponse> {
  const agentId = owner(sessionId);
  try {
    return await apiJson<CoworkSteerResponse>(AgentRoute.Steer(sessionId), postJson({ text, clientSteerId }), agentId);
  } catch (error) {
    if (error instanceof Error && error.message === AgentError.NoTurn) {
      const result = await start({ sessionId, prompt: text });
      if (result.success) return { success: true, status: CoworkSteerStatus.Accepted, clientSteerId };
      return { success: false, status: CoworkSteerStatus.Rejected, clientSteerId, error: result.error };
    }
    return { ...fail(error), status: CoworkSteerStatus.Rejected, clientSteerId };
  }
}

async function mutate(id: string, changes?: { title?: string; pinned?: boolean; modelOverride?: string; thinkingLevel?: string }) {
  try {
    await apiJson(AgentRoute.Session(id), changes ? { ...postJson(changes), method: 'PATCH' } : { method: 'DELETE' }, owner(id));
    return success;
  } catch (error) { return fail(error); }
}

export const modelSession: Window['electron']['openclaw']['session'] = {
  async patch({ sessionId, patch }) {
    if (patch.model === undefined && patch.thinkingLevel === undefined) return fail(new Error(AgentError.InvalidInput));
    const result = await mutate(sessionId, {
      modelOverride: patch.model === undefined ? undefined : webSessionRef(patch.model?.trim() ?? ''),
      thinkingLevel: patch.thinkingLevel === undefined ? undefined : patch.thinkingLevel ?? '',
    });
    return result.success ? getSession(sessionId) : result;
  },
};
const nothing = () => () => {};
function permissionPreset(sessionId?: string, preset?: DshPermissionPreset) {
  const id = sessionId && !sessionId.startsWith(COWORK_TEMP_SESSION_ID_PREFIX) ? sessionId : undefined;
  return apiJson(AgentRoute.Permission, postJson({ id, preset }), id ? owner(id) : getAgentId());
}
export const dshHost = {
  openEcosystemView,
  onConnectionChanged: connection.subscribe,
  getSessionRecovery: (id: string) => apiJson(AgentRoute.Recovery, postJson({ id }), owner(id)),
  getPermissionPreset: (id?: string) => permissionPreset(id),
  setPermissionPreset: (preset: DshPermissionPreset, id?: string) => permissionPreset(id, preset),
};

export const cowork = {
  ...subagents(owner),
  submitSteer,
  getSubmissionReceipt: (id: string, submissionId: string) => lookupSubmission(owner(id), submissionId, id),
  ...memory,
  ...imageExports,
  ...advancedBridge(owner, origins, getSession, (row, agent, previousMessageId) => {
    if (isWatching(row.id)) return;
    const last = row.messages.findIndex(item => item.messageId === previousMessageId);
    relaySnapshot({ row, added: row.messages.slice(last + 1), updated: [] });
    if (row.running) restoreLiveSession(row, agent);
    else status.send({ sessionId: row.id, status: row.status ?? Status.Completed });
  }, (sessionId, item) => message.send({ sessionId, message: {
    id: item.messageId, type: item.role, timestamp: item.timestamp, content: item.content, metadata: item.metadata,
  } })),
  setConfig: async ({ memoryEnabled: enabled }: { memoryEnabled?: boolean }) =>
    ({ success: typeof enabled === 'boolean' && await setMemoryEnabled(enabled) }),
  onStreamSubmissionAccepted: accepted.subscribe,
  onStreamMessage: message.subscribe, onStreamMessageUpdate: update.subscribe, onStreamComplete: complete.subscribe,
  onStreamError: failed.subscribe, onStreamPermission: permission.subscribe, onStreamPermissionDismiss: dismiss.subscribe,
  ...imSessionEvents(origins), onStreamSessionStatus: status.subscribe,
  onMediaStatusPollUpdate: nothing, ...notices.bridge,
  getConfig: async () => ({ ...success, config: {
    workingDirectory: defaultDirectory(), agentEngine: 'dsh', executionMode: 'local', systemPrompt: '', memoryEnabled: await memoryEnabled().catch(() => false),
  } }),
  ...createSessionTools(listSessions, getSession), getSession, startSession: start, continueSession: start,
  renameSession: ({ sessionId, title }: { sessionId: string; title: string }) => mutate(sessionId, { title }),
  ...advancedSessions(owner, origins, listSessions, pending, id => {
    if (isWatching(id)) return;
    const agent = owner(id);
    void apiJson<AgentSession>(AgentRoute.Session(id), {}, agent)
      .then(row => restoreLiveSession(row, agent)).catch(() => {});
  }),
  deleteSession: (id: string) => mutate(id),
  deleteSessions: async (ids: string[]) => (await Promise.all(ids.map(id => mutate(id)))).find(result => !result.success) ?? success,
  stopSession: async (id: string) => {
    await apiJson(AgentRoute.Stop(id), postJson({}), owner(id));
    return success;
  },
  respondToPermission: async ({ requestId, result }: CoworkPermissionResponse) => {
    const id = approvals.get(requestId);
    if (!id) return fail(new Error(AgentError.Expired));
    await apiJson(AgentRoute.Approval(id), postJson({ id: requestId, allow: result.behavior === 'allow', result }), owner(id));
    approvals.delete(requestId);
    dismiss.send({ requestId });
    return success;
  },
  remoteManaged: async (id: string) => ({ ...success, remoteManaged: remoteSessions.has(id) }),
};
