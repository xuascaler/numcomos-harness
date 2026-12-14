import { CoworkSideChatStore } from '../../main/coworkSideChatStore';
import type { DshRuntimeAdapter } from '../../main/libs/agentEngine/dshRuntimeAdapter';
import { resolveAllowedSkillIdsForTurn } from '../../main/libs/dsh/dshAgentSync';
import type { DshHostManager } from '../../main/libs/dsh/dshHostManager';
import { DshSideChatManager } from '../../main/libs/dsh/dshSideChatManager';
import { AgentModelSelectionMode } from '../../shared/agent/constants';
import {
  CoworkSideChatIpcChannel as Side, type CoworkSideChatPermissionRequest, type CoworkSideChatPermissionResult,
  CoworkSideChatStatus as Status,
} from '../../shared/cowork/sideChat';
import type { AdvancedDeps } from './advanced';
import { copyHistory } from './advancedHistory';
import { chatContext } from './attachments';
import { defaultModelRef, isConfigured, type ModelConfig, resolveWebModel } from './config';
import { AgentError, AgentEvent } from './constants';
import type { SkillCatalog } from './skills';
import type { SessionStore } from './store';
import { Turn } from './turn';

export function createSideManager(
  store: SessionStore, host: DshHostManager, adapter: () => DshRuntimeAdapter, config: () => ModelConfig, skills: SkillCatalog,
) {
  const profile = () => store.options.getAgent?.() ?? store.options.agent;
  class OwnedSideChats extends CoworkSideChatStore {
    override findByDshSessionId(id: string) {
      const match = super.findByDshSessionId(id);
      return match && store.row(match.parentSessionId) ? match : null;
    }
  }
  const sideChatStore = new OwnedSideChats(store.db);
  // Other agents may still be running against the same database.
  store.db.prepare('UPDATE cowork_side_chats SET status=? WHERE status=? AND parent_session_id IN (SELECT id FROM sessions WHERE agentId=?)')
    .run(Status.Idle, Status.Running, store.options.agentId);
  const manager: DshSideChatManager = new DshSideChatManager({
    sideChatStore,
    coworkStore: {
      getSession: store.getSession.bind(store), addMessage: store.addMessage.bind(store), updateSession: store.updateSession.bind(store),
      forkSession: options => copyHistory(store, options.sourceSessionId, options.forkedFromMessageId ?? null, options.title || '', null),
    },
    hostManager: {
      isReady: () => host.isReady(), getClient: () => host.getClient(), start: () => host.start(),
      deleteSessionFiles: id => host.deleteSessionFiles(id),
      bindSessionContext: context => {
        // Keep browser/MCP callbacks distinct from a concurrently running
        // parent. The DSH manager still owns the original parent relationship.
        const owner = context.sideChat ? manager.resolveSideChatOwner(context.sessionId) : null;
        if (context.sideChat && (!owner || !store.row(owner.parentSessionId))) throw new Error(AgentError.Expired);
        return host.bindSessionContext(owner ? { ...context, coworkSessionId: owner.sideChatId } : context);
      },
    },
    resolveDefaultPermissionPreset: () => store.defaultPreset,
    resolveModelSelection: (_id, override) => {
      const agent = profile();
      const ref = override || (agent?.modelSelectionMode !== AgentModelSelectionMode.Inherit && agent?.model) || defaultModelRef(config());
      return resolveWebModel(config(), ref);
    },
    resolveAllowedSkillIds: (_id, agentId) => {
      const enabled = skills.list().filter(item => item.enabled).map(item => item.id);
      return resolveAllowedSkillIdsForTurn({ agentId, agentSkillIds: profile()?.skillIds, optionSkillIds: enabled }) ?? enabled;
    },
    resolveParentDshSessionId: id => adapter().resolveExistingDshSessionId(id),
    ensureHostReadyClient: () => adapter().ensureReadyClientForSideChat(),
  });
  return manager;
}

interface SideTurn {
  parent: string;
  turn: Turn;
  done: PromiseWithResolvers<void>;
  permission?: CoworkSideChatPermissionRequest;
}

export function createSideApi({ store, harness, settings, pending, removing, isClosed }: AdvancedDeps) {
  const manager = harness.sideChats;
  const active = new Map<string, SideTurn>();
  const watchers = new Map<string, Set<(action?: Side, data?: unknown) => void>>();
  const push = (id: string, channel: Side, data: unknown) => watchers.get(id)?.forEach(send => send(channel, data));
  manager.on('message', event => push(event.sideChatId, Side.StreamMessage, event));
  manager.on('messageUpdate', event => push(event.sideChatId, Side.StreamMessageUpdate, event));
  manager.on('permissionRequest', event => push(event.sideChatId, Side.StreamPermission, event));
  manager.on('permissionResolved', event => push(event.sideChatId, Side.StreamPermissionResolved, event));
  manager.on('metaChanged', event => push(event.sideChat.id, Side.StreamMetaChanged, event));
  manager.on('status', event => {
    push(event.sideChatId, Side.StreamStatus, event);
    if (event.status !== Status.Running) active.get(event.sideChatId)?.done.resolve();
  });

  function stream(id: string) {
    const encoder = new TextEncoder();
    const listeners = watchers.get(id) ?? new Set();
    watchers.set(id, listeners);
    let release: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (action?: Side, data?: unknown) => {
          if (!action) { release(); controller.close(); return; }
          controller.enqueue(encoder.encode(JSON.stringify({ action, data }) + '\n'));
        };
        release = () => {
          listeners.delete(send);
          if (!listeners.size) watchers.delete(id);
        };
        listeners.add(send);
      },
      cancel() { release(); },
    });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } });
  }

  function submit(parent: string, id: string, data: Record<string, unknown>) {
    if (active.has(id)) throw new Error(AgentError.Busy);
    if (!isConfigured(settings.config)) throw new Error(AgentError.NotConfigured);
    const { prompt, displayPrompt, modelOverride, thinkingLevel } = data;
    if (typeof prompt !== 'string' || prompt.length > 64000) throw new Error(AgentError.InvalidInput);
    const model = typeof modelOverride === 'string' ? modelOverride : store.row(parent)?.modelOverride || '';
    const selection = resolveWebModel(settings.config, model || defaultModelRef(settings.config));
    const images = !!settings.config.providers?.[selection.provider]?.models.find(entry => entry.id === selection.model)?.supportsImage;
    const { options } = chatContext(data, store.row(parent)?.cwd || store.root, images);
    const request = { parentSessionId: parent, sideChatId: id };
    const done = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<Response>();
    const turn = new Turn('', event => {
      if (event.type !== AgentEvent.Approval || !turn.approval) return;
      const { id: requestId, tool: toolName, toolInput, detail } = turn.approval;
      const approval = { ...request, requestId, toolName, toolInput: toolInput ?? { detail } };
      item.permission = approval;
      manager.emit('permissionRequest', approval);
    });
    const item: SideTurn = { turn, parent, done };
    active.set(id, item);
    settings.running++;
    const task = harness.run(settings.config, '', turn, id, true, model, [], {}, undefined, async () => {
      if (isClosed() || !store.row(parent) || manager.getParentSessionId(id) !== parent) throw new Error(AgentError.Expired);
      const response = stream(id);
      await manager.sendMessage({
        ...request, prompt, modelOverride: model,
        displayPrompt: typeof displayPrompt === 'string' ? displayPrompt : undefined,
        thinkingLevel: typeof thinkingLevel === 'string' ? thinkingLevel : undefined,
        selectedTextSnippets: options.selectedTextSnippets, imageAttachments: options.imageAttachments,
      });
      ready.resolve(response);
      await done.promise;
    }, parent).catch(error => ready.reject(error)).finally(() => {
      active.delete(id);
      settings.running--;
      pending.delete(task);
      watchers.get(id)?.forEach(send => send());
    });
    pending.add(task);
    return ready.promise;
  }

  async function stop(id: string) {
    const item = active.get(id);
    if (item && !manager.isSideChatActive(id)) item.turn.controller.abort();
    await manager.stopSideChat(id);
    item?.done.resolve();
  }
  return {
    async handle(data: Record<string, unknown>) {
      const { action, sideChatId: id, parentSessionId, title, forkedFromMessageId, result, requestId } = data;
      const parent = typeof parentSessionId === 'string' ? parentSessionId : typeof id === 'string' && manager.getParentSessionId(id);
      const fail = () => Response.json({ success: false });
      if (!parent || isClosed() || !store.row(parent) || store.row(parent)?.imPlatform || removing.has(parent)) return fail();
      const check = () => {
        if (isClosed() || !store.row(parent) || typeof id !== 'string' || manager.getParentSessionId(id) !== parent) throw new Error(AgentError.Expired);
      };
      try {
        if (action === Side.List) return Response.json({ success: true, sideChats: manager.listSideChats(parent) });
        if (action === Side.Create) {
          const from = typeof forkedFromMessageId === 'string' ? forkedFromMessageId : null;
          if (from && !store.getMessage(parent, from)) return fail();
          const sideChat = manager.createSideChat({
            parentSessionId: parent, title: typeof title === 'string' ? title : undefined, forkedFromMessageId: from,
          });
          return Response.json({ success: true, sideChat });
        }
        if (typeof id !== 'string') return fail();
        check();
        switch (action) {
          case Side.Get: {
            const details = manager.getSideChat(id);
            const permission = active.get(id)?.permission;
            if (permission) details.pendingPermissions.push(permission);
            return Response.json({ success: true, ...details });
          }
          case Side.SendMessage: return await submit(parent, id, data);
          case Side.StreamMessage: return active.has(id) ? stream(id) : new Response();
          case Side.Stop: await stop(id); break;
          case Side.Delete:
            await stop(id);
            await manager.deleteSideChat(id, check);
            break;
          case Side.Rename:
            if (typeof title !== 'string' || !title.trim()) return fail();
            return Response.json({ success: true, sideChat: manager.renameSideChat(id, title) });
          case Side.Promote: {
            const promoted = await manager.promoteSideChat(parent, id, check);
            return Response.json({ success: true, sessionId: promoted.id });
          }
          case Side.RespondPermission: {
            const answer = result as CoworkSideChatPermissionResult;
            if (typeof requestId !== 'string' || !['allow', 'deny'].includes(answer?.behavior)) return fail();
            const item = active.get(id);
            if (item?.permission?.requestId === requestId) {
              if (!item.turn.decide(requestId, answer.behavior === 'allow', answer)) return fail();
              item.permission = undefined;
              manager.emit('permissionResolved', { parentSessionId: parent, sideChatId: id, requestId });
            } else if (!manager.respondToPermission(requestId, answer, id)) return fail();
            break;
          }
          default: return fail();
        }
        return Response.json({ success: true });
      } catch { return fail(); }
    },
    async remove(parent: string) {
      for (const [id, item] of active) if (item.parent === parent) await stop(id);
      await manager.deleteSideChatsForParent(parent);
    },
    async close() {
      await Promise.allSettled([...active.keys()].map(stop));
      manager.stopAll();
    },
  };
}
