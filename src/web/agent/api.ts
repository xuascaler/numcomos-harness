import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { buildSessionTitleFromInput } from '../../common/sessionTitle';
import { t } from '../../main/i18n';
import { AgentModelSelectionMode } from '../../shared/agent/constants';
import type { GenerateAgentDraftRequest } from '../../shared/agent/draft';
import { CoworkSessionStatusValue as Status, desktopRequestId } from '../../shared/cowork/constants';
import { CoworkSteerStatus } from '../../shared/cowork/steer';
import { DshDeliveryOutcome } from '../../shared/dshEngine/hostConstants';
import { DshView } from '../../shared/localWeb/constants';
import { WEB_IMAGE_EDIT_ROUTE } from '../../shared/localWeb/imageEditing';
import { ManagedWeb } from '../../shared/localWeb/managed';
import { TRANSCRIBE_ROUTE, WEB_DECISION_ROUTE } from '../../shared/localWeb/models';
import { officeEditorForPath } from '../../shared/office/editors';
import { ModelThinkingLevel } from '../../shared/providers/modelThinking';
import { BROWSER_CONFIG_ROUTE } from '../browse/constants';
import { createInbox } from '../im/inbound';
import { createMcpApi } from '../mcp/api';
import { McpRoute } from '../mcp/constants';
import { editImage } from '../media/editor';
import { transcribeRecording } from '../media/voice';
import { subagentRequest } from '../workspaces/delegation';
import { safeDirectory, safeFilePath, validName } from '../workspaces/paths';
import { createAdvancedApi } from './advanced';
import { advancedFields, nextPinOrder } from './advancedStore';
import { chatContext } from './attachments';
import { credentialProtection, defaultModelRef, initialConfig, isConfigured, isModelRef, type ModelConfig, publicModelConfig, resolveWebModel, updateConfig } from './config';
import { AgentEngine, AgentError, AgentEvent, AgentRole, AgentRoute } from './constants';
import { decisionAction } from './decision';
import { agentDraftResponse } from './draft';
import { Harness } from './harness';
import { sessionMessage } from './messages';
import { modelRequest } from './modelRequests';
import { exportWebProviders } from './providerTransfer';
import { scheduledExecutor } from './scheduled';
import { type AgentOptions, SessionStore } from './store';
import { isSubmissionId, markDelivery, retryable, submissionReceipt, submissionSession } from './submissions';
import { Turn } from './turn';

const RequestMethod = { Read: 'GET', Write: 'POST', Patch: 'PATCH', Delete: 'DELETE' } as const;
const STREAM_HEADERS = { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' };
const SESSION_PREFIX = AgentRoute.Sessions + '/';

// Share configuration and live connectors across agents, isolating unrelated services.
const standalone = {};
const profiles = new WeakMap<object, {
  config: ModelConfig; directory: string; users: number; running: number; mcp: ReturnType<typeof createMcpApi>;
}>();

function fail(error: AgentError, status = 400) {
  return Response.json({ error }, { status });
}

async function readJSON(request: Request): Promise<Record<string, unknown> | undefined> {
  const data = await request.json().catch((): null => null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
}

function errorCode(error: unknown, turn: Turn): AgentError {
  if (turn.signal.aborted) return AgentError.Cancelled;
  if (error instanceof Error && Object.values<string>(AgentError).includes(error.message)) {
    return error.message as AgentError;
  }
  if (error instanceof DOMException && (error.name === 'NetworkError' || error.name === 'TimeoutError')) return AgentError.Network;
  return AgentError.Provider;
}

function validAttachment(root: string, file: unknown): file is string {
  if (typeof file !== 'string' || !officeEditorForPath(file)) return false;
  try {
    safeFilePath(root, file);
    return true;
  } catch {
    return false;
  }
}

export function createAgentApi(root: string, options: AgentOptions = {
  agentId: 'main', dataDir: resolve(process.env.LOBSTER_AGENT_DATA || join(root, '.agent')),
}) {
  if (!validName(options.agentId)) throw new Error(AgentError.InvalidInput);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const store = new SessionStore(safeDirectory(root), options);
  const { db } = store;
  const running = new Map<string, Turn>();
  const settling = new Map<Turn, Promise<void>>();
  const removing = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const service = options.coordinator ?? standalone;
  const directory = options.preferencesDir ?? options.dataDir;
  const settings = profiles.get(service) ?? {
    config: options.managedModel ?? initialConfig(directory), directory, users: 0, running: 0,
    mcp: createMcpApi(options.sharedDataDir ?? options.dataDir),
  };
  profiles.set(service, settings);
  const { mcp } = settings;
  const harness = new Harness(store, mcp, () => settings.config);
  settings.users++;
  let closed = false;
  const inbox = createInbox({ store, harness, running, removing, settling, settings, isClosed: () => closed });
  const advanced = createAdvancedApi({ store, harness, running, removing, settling, pending, settings, isClosed: () => closed });

  function chat(request: Request, input: Record<string, unknown>) {
    const { config } = settings;
    if (!isConfigured(config)) return fail(AgentError.NotConfigured, 409);
    const { message, sessionId, model = '', filePath = '', activeSkillIds = [], submissionId, retryMessageId } = input;
    if (typeof message !== 'string' || !message.trim() || message.length > 64_000
      || typeof model !== 'string' || model.length > 289 || /[\x00-\x1f\x7f]/.test(model)
      || !Array.isArray(activeSkillIds) || activeSkillIds.length > 128
      || activeSkillIds.some(skill => typeof skill !== 'string' || !validName(skill))
      || (input.cwd !== undefined && typeof input.cwd !== 'string')
      || (sessionId !== undefined && typeof sessionId !== 'string')) return fail(AgentError.InvalidInput);
    if ((submissionId !== undefined && !isSubmissionId(submissionId))
      || (retryMessageId !== undefined && (!sessionId || !isSubmissionId(retryMessageId)))) return fail(AgentError.InvalidInput);
    const messageId = typeof retryMessageId === 'string' ? retryMessageId : typeof submissionId === 'string' ? submissionId : undefined;
    const requestId = messageId && desktopRequestId(messageId);
    const id = typeof sessionId === 'string' ? sessionId : randomUUID();
    if (running.has(id) || removing.has(id)) return fail(AgentError.Busy, 409);
    const row = store.row(id);
    if (row && (row.status === Status.Running || harness.adapter.hasPendingMessageEdit(id))) return fail(AgentError.Busy, 409);
    if (row?.imPlatform) return fail(AgentError.InvalidInput, 403);
    if (sessionId !== undefined && !row) return fail(AgentError.NotFound, 404);
    if (messageId) {
      if (retryMessageId) {
        if (!retryable(store, id, messageId, message.trim())) return fail(AgentError.InvalidInput, 409);
      } else if (submissionSession(store, messageId)) return fail(AgentError.Busy, 409);
    }
    let cwd: string;
    try {
      const requested = row?.cwd || (typeof input.cwd === 'string' ? input.cwd.trim() : '');
      cwd = options.resolveCwd?.(requested) ?? store.root;
      if (requested && !options.resolveCwd && requested !== store.root) return fail(AgentError.InvalidInput);
    } catch { return fail(AgentError.InvalidInput); }
    if (filePath !== '' && !validAttachment(cwd, filePath)) return fail(AgentError.InvalidInput);
    const profile = options.getAgent?.() ?? options.agent;
    const override = model.trim() || row?.modelOverride || '';
    const selection = resolveWebModel(config, override || (profile?.modelSelectionMode === AgentModelSelectionMode.Inherit
      ? defaultModelRef(config) : profile?.model?.trim() || defaultModelRef(config)));
    const supportsImage = !!config.providers?.[selection.provider]?.models.find(entry => entry.id === selection.model)?.supportsImage;
    let context: ReturnType<typeof chatContext>;
    try { context = chatContext(input, cwd, supportsImage); }
    catch { return fail(AgentError.InvalidInput); }
    const kits = harness.skills.kits.context(input.kitIds, input.kitReferences);
    const skillIds = [...new Set([...activeSkillIds, ...(kits?.resolvedKitCapabilities.skillIds ?? [])])];
    if (input.thinkingLevel && !Object.values<unknown>(ModelThinkingLevel).includes(input.thinkingLevel)) return fail(AgentError.InvalidInput);
    const title = row?.title ?? buildSessionTitleFromInput(
      typeof input.title === 'string' && input.title.trim() ? input.title : message, t('coworkDefaultSessionTitle'),
    );
    const initialMessage = store.runSessionTransaction(() => {
      if (!row) store.create(id, title, cwd);
      if (model.trim() && !row?.imPlatform) store.setModelOverride(id, model.trim());
      if (input.thinkingLevel) store.updateSession(id, { thinkingLevel: input.thinkingLevel as ModelThinkingLevel });
      // The live editor is explicit on every turn; reopening a conversation
      // never grants access to a document that happens to have the same name.
      store.bindDocument(id, filePath);
      store.updateSession(id, { status: Status.Running });
      if (retryMessageId && messageId) {
        store.updateMessageContent(id, messageId, message.trim(), { dshDelivery: null });
        return store.getMessage(id, messageId)!;
      }
      return store.addMessage(id, { type: AgentRole.User, content: message.trim(),
        metadata: { ...context.metadata, ...kits, ...(skillIds.length ? { skillIds } : {}),
          ...(requestId ? { requestId, submissionOwner: options.agentId } : {}) } },
      undefined, { id: messageId });
    });

    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const send = (event: { type: AgentEvent } & Record<string, unknown>) => {
      stream?.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
    };
    const turn = new Turn(filePath, send);
    const detach = () => {
      stream = undefined;
      if (filePath) turn.controller.abort();
    };
    const disconnect = () => { stream?.close(); detach(); };
    const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; }, cancel: detach });
    running.set(id, turn);
    settings.running++;
    send({ type: AgentEvent.Session, id, title, cwd, agentId: options.agentId, messageId: initialMessage.id, requestId, retry: !!retryMessageId });
    request.signal.addEventListener('abort', disconnect, { once: true });
    if (request.signal.aborted) disconnect();

    const complete = async () => {
      let error: AgentError | undefined;
      try {
        turn.signal.throwIfAborted();
        await harness.run(config, message.trim(), turn, id, !!row, override, skillIds, { ...context.options, ...kits }, requestId);
        turn.signal.throwIfAborted();
      } catch (reason) {
        error = errorCode(reason, turn);
      } finally {
        running.delete(id);
        settings.running--;
        request.signal.removeEventListener('abort', disconnect);
        try {
          if (messageId) {
            const outcome = turn.signal.aborted ? DshDeliveryOutcome.Cancelled
              : error === AgentError.DshUnavailable ? DshDeliveryOutcome.Unsent : DshDeliveryOutcome.Unconfirmed;
            markDelivery(store, id, messageId, turn, outcome);
          }
          const status = turn.signal.aborted ? Status.Idle : error ? Status.Error : Status.Completed;
          store.updateSession(id, { status });
        } catch {
          error = AgentError.Provider;
        }
        send(error ? { type: AgentEvent.Error, error } : { type: AgentEvent.Done });
        stream?.close();
      }
    };
    const task = complete().catch(() => {
      // Turn cleanup should never reject into the process if the transport
      // closes while delivering the terminal event. Keep diagnostics content-free.
      console.error('[WebAgent] Could not finish chat stream');
      stream?.error(new Error(AgentError.Network));
    });
    settling.set(turn, task);
    pending.add(task);
    void task.then(() => {
      settling.delete(turn);
      pending.delete(task);
    });
    return new Response(body, { headers: STREAM_HEADERS });
  }

  async function handle(request: Request): Promise<Response> {
    if (closed) return fail(AgentError.Busy, 503);
    const path = new URL(request.url).pathname;
    const method = request.method;
    const { config } = settings;
    if (options.managedModel && (path === AgentRoute.ExportProviders || path === AgentRoute.ModelRequest ||
      path === WEB_DECISION_ROUTE || (path === AgentRoute.Config && method !== RequestMethod.Read))) {
      return fail(AgentError.InvalidConfig, 403);
    }
    if (path === DshView.Route) {
      if (method !== RequestMethod.Write) return fail(AgentError.InvalidInput, 405);
      const input = await readJSON(request);
      if (!input || Object.keys(input).length) return fail(AgentError.InvalidInput);
      try {
        const launch = await harness.openEcosystem(config, new URL(request.url).origin, request.headers.get(ManagedWeb.Binding) ?? undefined);
        return Response.json(launch, { headers: { 'cache-control': 'no-store' } });
      } catch {
        console.warn('[WebAgent] DSH view unavailable');
        return fail(AgentError.DshUnavailable, 503);
      }
    }
    if (Object.values<string>(McpRoute).includes(path)) return mcp(request, () => options.resolveCwd?.('') ?? store.root);
    if (path === AgentRoute.Memory || path.startsWith(AgentRoute.Memory + '/')) return harness.memory.handle(request);
    if (path === AgentRoute.Advanced && method === RequestMethod.Write) return advanced.handle(await readJSON(request) ?? {});
    if (path === AgentRoute.Draft && method === RequestMethod.Write) {
      const input = await readJSON(request);
      if (!input || !isConfigured(config)) return fail(AgentError.NotConfigured, 409);
      try { return agentDraftResponse(input as unknown as GenerateAgentDraftRequest, config, options, request.signal); }
      catch { return fail(AgentError.InvalidInput); }
    }
    if (path === WEB_IMAGE_EDIT_ROUTE && method === RequestMethod.Write) return editImage(request, store, config.media?.image);
    if (path === WEB_DECISION_ROUTE && method === RequestMethod.Write) return decisionAction(request, settings);
    if (path === AgentRoute.ExportProviders && method === RequestMethod.Write) return exportWebProviders(request, config);
    if (path === AgentRoute.ModelRequest && method === RequestMethod.Write) return modelRequest(request, config);
    if (path === TRANSCRIBE_ROUTE && method === RequestMethod.Write) {
      if (!config.media?.voice) return fail(AgentError.NotConfigured, 409);
      try {
        const pcm = new Uint8Array(await request.arrayBuffer());
        const text = await transcribeRecording(config.media.voice, pcm, request.signal);
        return Response.json({ text }, { headers: { 'cache-control': 'no-store' } });
      } catch { return fail(AgentError.Provider); }
    }
    if (path === AgentRoute.Skills) return harness.skills.handle(request);
    if (path === BROWSER_CONFIG_ROUTE) return harness.browser.handle(request);
    if (path === AgentRoute.Recovery && method === RequestMethod.Write) {
      const data = await readJSON(request);
      if (typeof data?.id !== 'string') return fail(AgentError.InvalidInput);
      return Response.json(harness.recovery(data.id));
    }
    if (path === AgentRoute.Permission && method === RequestMethod.Write) {
      const data = await readJSON(request);
      if (!data || (data.id !== undefined && typeof data.id !== 'string')) return fail(AgentError.InvalidInput);
      try { return Response.json(await harness.permissions(data.id as string | undefined, data.preset)); }
      catch { return Response.json({ ok: false }); }
    }
    if (path === AgentRoute.Subagents && method === RequestMethod.Write) {
      return subagentRequest(harness.children, await readJSON(request) ?? {}, id => running.has(id) || removing.has(id), id => !!store.row(id));
    }
    if (path === AgentRoute.Sessions && method === RequestMethod.Read) {
      const sessions = store.list().map(row => ({
        ...row, ...advancedFields(db, row.id), agentId: options.agentId, pinned: !!row.pinned, filePath: row.filePath ?? undefined,
        running: running.has(String(row.id)) || row.status === Status.Running,
      }));
      return Response.json({ sessions, ...publicModelConfig(config), engine: AgentEngine.Dsh });
    }
    if (path === AgentRoute.Config && method === RequestMethod.Read) {
      return Response.json({ ...publicModelConfig(config), engine: AgentEngine.Dsh }, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === AgentRoute.Config && method === RequestMethod.Write) {
      const data = await readJSON(request);
      if (settings.running) return fail(AgentError.Busy, 409);
      try {
        const next = updateConfig(data ?? {}, config, settings.directory);
        const protection = credentialProtection(next);
        if (protection) mcp.unlock(protection);
        settings.config = next;
      } catch {
        return fail(AgentError.InvalidConfig);
      }
      await harness.refreshEcosystem(settings.config).catch(() => console.warn('[WebAgent] DSH view settings refresh failed'));
      return Response.json({ ok: true, config: publicModelConfig(settings.config) }, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === AgentRoute.Submission && method === RequestMethod.Write) {
      const data = await readJSON(request);
      if (!data || !isSubmissionId(data.submissionId)
        || (data.sessionId !== undefined && typeof data.sessionId !== 'string')) return fail(AgentError.InvalidInput);
      return Response.json(await submissionReceipt(store, harness, running, data.submissionId, typeof data.sessionId === 'string' ? data.sessionId : undefined));
    }
    if (path === AgentRoute.Chat && method === RequestMethod.Write) {
      const data = await readJSON(request);
      return data ? chat(request, data) : fail(AgentError.InvalidInput);
    }
    if (!path.startsWith(SESSION_PREFIX)) return fail(AgentError.NotFound, 404);
    const id = path.slice(SESSION_PREFIX.length).split('/')[0];
    if (path === AgentRoute.Session(id) && method === RequestMethod.Read && !running.has(id) && store.row(id)?.nativeId) {
      await harness.coordinator.external.reconcile(id);
    }
    const row = store.row(id);
    if (!row) return fail(AgentError.NotFound, 404);
    const active = running.get(id);
    if (path === AgentRoute.Session(id) && method === RequestMethod.Read) {
      const runId = new URL(request.url).searchParams.get('runId');
      const history = runId && row.scheduledTaskId ? store.runMessages(id, runId) : store.messages(id);
      const messages = history.map(sessionMessage).filter(Boolean);
      return Response.json({ id, ...advancedFields(db, id), pinOrder: row.pinOrder, createdAt: row.createdAt, claudeSessionId: row.nativeId, cwd: row.cwd, title: row.title, updatedAt: row.updatedAt,
        running: (!!active || row.status === Status.Running) && !runId, source: row.source,
        agentId: options.agentId, pinned: !!row.pinned, status: row.status, scheduledTaskId: row.scheduledTaskId,
        imPlatform: row.imPlatform, modelOverride: row.modelOverride, thinkingLevel: row.thinkingLevel,
        messages, approval: runId ? undefined : active?.approval, filePath: row.filePath ?? undefined });
    }
    if (path === AgentRoute.Session(id) && method === RequestMethod.Patch) {
      if (!active && row.status === Status.Running) return fail(AgentError.Busy, 409);
      const data = await readJSON(request);
      const title = data?.title ?? row.title;
      const pinned = data?.pinned ?? !!row.pinned;
      if (!data || typeof title !== 'string' || !title.trim() || title.length > 256 || typeof pinned !== 'boolean') {
        return fail(AgentError.InvalidInput);
      }
      if (data.thinkingLevel !== undefined && data.thinkingLevel !== ''
        && !Object.values<unknown>(ModelThinkingLevel).includes(data.thinkingLevel)) return fail(AgentError.InvalidInput);
      if (data.modelOverride !== undefined) {
        if (active || removing.has(id)) return fail(AgentError.Busy, 409);
        const ref = data.modelOverride;
        if (typeof ref !== 'string' || (ref && !isModelRef(config, ref))) return fail(AgentError.InvalidInput);
        store.setModelOverride(id, ref);
      }
      if (data.thinkingLevel !== undefined) {
        if (active || removing.has(id)) return fail(AgentError.Busy, 409);
        store.updateSession(id, { thinkingLevel: data.thinkingLevel as ModelThinkingLevel | '' });
      }
      const pinOrder = pinned ? (row.pinned ? row.pinOrder : null) ?? nextPinOrder(db) : null;
      db.prepare('UPDATE sessions SET title=?,pinned=?,pinOrder=? WHERE id=?').run(title.trim(), Number(pinned), pinOrder, id);
      if (row.nativeId && title.trim() !== row.title) harness.coordinator.external.rename(id, title.trim());
      if (row.imPlatform) inbox.notify(id);
      return Response.json({ ok: true, pinOrder });
    }
    if (path === AgentRoute.Session(id) && method === RequestMethod.Delete) {
      if (active || row.status === Status.Running || removing.has(id)) return fail(AgentError.Busy, 409);
      removing.add(id);
      try {
        await advanced.remove(id);
        harness.coordinator.external.remove(id);
        if (row.imPlatform) options.forgetImSession?.(id);
        return Response.json({ ok: true });
      } catch {
        return fail(AgentError.DshUnavailable, 503);
      } finally {
        removing.delete(id);
      }
    }
    if (method !== RequestMethod.Write) return fail(AgentError.NotFound, 404);
    if (path === AgentRoute.Stop(id)) {
      if (active) {
        active.controller.abort();
        // The original renderer may immediately submit the selected queue item.
        // The previous stream must stop owning this session first.
        await settling.get(active);
      } else if (harness.coordinator.external.isFollowing(id)) {
        const stopped = await harness.coordinator.external.stop(id).catch(() => false);
        if (!stopped) return fail(AgentError.DshUnavailable, 503);
      }
      return Response.json({ ok: true });
    }
    const body = await readJSON(request);
    if (!body) return fail(AgentError.InvalidInput);
    if (row.imPlatform) {
      if (path !== AgentRoute.Approval(id)) return fail(AgentError.InvalidInput, 403);
      return await inbox.decide(id, body.id, body.allow, body.result) ? Response.json({ ok: true }) : fail(AgentError.Expired, 409);
    }
    if (path === AgentRoute.Steer(id)) {
      const { text, clientSteerId } = body;
      if (typeof text !== 'string' || !text.trim() || text.length > 64_000
        || typeof clientSteerId !== 'string' || !/^steer-[a-z0-9_-]{1,128}$/i.test(clientSteerId)) {
        return fail(AgentError.InvalidInput);
      }
      const cached = db.prepare(`SELECT content FROM messages WHERE sessionId=? AND role=?
        AND json_extract(metadata,'$.clientSteerId')=? LIMIT 1`).get(id, AgentRole.User, clientSteerId) as { content: string } | undefined;
      if (cached) return cached.content === text.trim()
        ? Response.json({ success: true, clientSteerId, status: CoworkSteerStatus.Accepted }) : fail(AgentError.InvalidInput);
      if (!active) return fail(AgentError.NoTurn, 409);
      if (active.unattended || active.signal.aborted || running.get(id) !== active) return fail(AgentError.Busy, 409);
      try { return Response.json(await harness.steer(id, active, clientSteerId, text.trim())); }
      catch (error) {
        const code = errorCode(error, active);
        if (code === AgentError.NoTurn) await settling.get(active);
        return fail(code, 409);
      }
    }
    const accepted = (path === AgentRoute.Approval(id) && active?.decide(body.id, body.allow, body.result))
      || (path === AgentRoute.Office(id) && active?.respond(body.requestId, body.result));
    return accepted ? Response.json({ ok: true }) : fail(AgentError.Expired, 409);
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const turn of running.values()) turn.controller.abort();
    await advanced.close();
    await inbox.close();
    await Promise.allSettled([...pending]);
    await harness.close();
    store.close();
    if (--settings.users === 0) {
      mcp.close();
      profiles.delete(service);
    }
  }
  function forgetDocument(filePath: string, deletedRoot?: string) {
    for (const [id, turn] of running) {
      if (turn.filePath === filePath && (!deletedRoot || deletedRoot === store.row(id)?.cwd)) turn.controller.abort();
    }
    db.prepare('DELETE FROM document_sessions WHERE filePath=? AND (? IS NULL OR id IN (SELECT id FROM sessions WHERE cwd=?))')
      .run(filePath, deletedRoot ?? null, deletedRoot ?? null);
  }

  const execute = scheduledExecutor(store, harness, settings, running, removing);
  const runTask: typeof execute = async (task, signal, runId) => {
    if (closed) return { stopped: true };
    const work = execute(task, signal, runId);
    pending.add(work);
    try { return await work; }
    finally { pending.delete(work); }
  };
  return Object.assign(handle, {
    mcpCount: mcp.activeCount,
    close, forgetDocument, runTask, inbox, isRunning: (agentId: string) => (agentId === options.agentId && running.size > 0)
      || [...running.keys()].some(id => !!db.prepare('SELECT 1 FROM subagent_runs WHERE parent_session_id=? AND agent_id=? AND status=?')
        .get(id, agentId, Status.Running)),
    channelHost: { host: harness.host, start: () => harness.start() },
  });
}
