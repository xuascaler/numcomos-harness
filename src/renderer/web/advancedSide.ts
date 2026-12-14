import {
  type CoworkSideChatGetResponse, CoworkSideChatIpcChannel as Side, type CoworkSideChatListResponse,
  type CoworkSideChatPromoteResponse, CoworkSideChatStatus as Status,
} from '@shared/cowork/sideChat';

import { AgentRoute } from '../../web/agent/constants';
import { apiFetch, apiJson, getAgentId, postJson } from './api';
import { errorMessage } from './files';

type Bridge = NonNullable<Window['electron']['cowork']['sideChat']>;

export function sideBridge(owner: (id: string) => string, origins: Map<string, string>): Bridge {
  const parents = new Map<string, string>();
  const streams = new Set<string>();
  const listeners = new Map<Side, Set<(event: never) => void>>();
  const subscribe = (action: Side) => (callback: (event: never) => void) => {
    const subscriptions = listeners.get(action) ?? new Set();
    subscriptions.add(callback);
    listeners.set(action, subscriptions);
    return () => { subscriptions.delete(callback); };
  };
  const dispatch = (action: Side, data: unknown) => listeners.get(action)?.forEach(callback => callback(data as never));
  const call = async <T>(action: Side, options: { parentSessionId?: string; sideChatId?: string }) => {
    const parent = options.parentSessionId || parents.get(options.sideChatId ?? '');
    try {
      return await apiJson<T>(AgentRoute.Advanced, postJson({ ...options, action }), parent ? owner(parent) : getAgentId());
    } catch (error) {
      return { success: false, error: errorMessage(error) };
    }
  };

  async function follow(sideChatId: string, response: Response) {
    streams.add(sideChatId);
    try {
      const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
      if (!reader) return;
      let buffer = '';
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
        const lines = (buffer + next.value).split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const event = JSON.parse(line);
          dispatch(event.action, event.data);
        }
      }
    } finally {
      streams.delete(sideChatId);
    }
  }

  // Reconnect to an existing DSH side task without resubmitting the question.
  async function reconnect(parentSessionId: string, sideChatId: string) {
    if (streams.has(sideChatId)) return;
    streams.add(sideChatId);
    try {
      const response = await apiFetch(AgentRoute.Advanced, postJson({
        action: Side.StreamMessage, parentSessionId, sideChatId,
      }), owner(parentSessionId));
      await follow(sideChatId, response);
      const detail = await call<CoworkSideChatGetResponse>(Side.Get, { parentSessionId, sideChatId });
      if (!('sideChat' in detail) || !detail.sideChat || streams.has(sideChatId)) return;
      const { messages, ...summary } = detail.sideChat;
      for (const message of messages) dispatch(Side.StreamMessage, { parentSessionId, sideChatId, message });
      dispatch(Side.StreamMetaChanged, { parentSessionId, sideChat: summary });
      dispatch(Side.StreamStatus, { parentSessionId, sideChatId, status: summary.status, error: summary.lastError });
    } catch {
      streams.delete(sideChatId);
    }
  }

  return {
    async list(options) {
      const result = await call<CoworkSideChatListResponse>(Side.List, options);
      if ('sideChats' in result) for (const side of result.sideChats ?? []) parents.set(side.id, side.parentSessionId);
      return result;
    },
    async get(options) {
      const result = await call<CoworkSideChatGetResponse>(Side.Get, options);
      if ('sideChat' in result && result.sideChat) {
        const { id, parentSessionId, status } = result.sideChat;
        parents.set(id, parentSessionId);
        if (status === Status.Running) void reconnect(parentSessionId, id);
      }
      return result;
    },
    async create(options) {
      const result = await call<Awaited<ReturnType<Bridge['create']>>>(Side.Create, options);
      if ('sideChat' in result && result.sideChat) parents.set(result.sideChat.id, options.parentSessionId);
      return result;
    },
    async sendMessage(options) {
      const { parentSessionId, sideChatId } = options;
      try {
        const paths = options.stagedAttachments?.map(file => file.sourceLocalPath ?? file.name) ?? [];
        const prompt = [options.prompt, ...paths.filter(path => !options.prompt.includes(path))].join('\n');
        const response = await apiFetch(AgentRoute.Advanced, postJson({ ...options, prompt, action: Side.SendMessage }), owner(parentSessionId));
        if (!response.headers.get('content-type')?.includes('application/x-ndjson')) return { success: false };
        void follow(sideChatId, response).catch(() => reconnect(parentSessionId, sideChatId));
        return { success: true };
      } catch (error) {
        return { success: false, error: errorMessage(error) };
      }
    },
    stop: options => call(Side.Stop, options),
    rename: options => call(Side.Rename, options),
    async delete(options) {
      const result = await call<Awaited<ReturnType<Bridge['delete']>>>(Side.Delete, options);
      if (result.success) parents.delete(options.sideChatId);
      return result;
    },
    async promote(options) {
      const result = await call<CoworkSideChatPromoteResponse>(Side.Promote, options);
      if ('sessionId' in result && result.sessionId) origins.set(result.sessionId, owner(options.parentSessionId));
      return result;
    },
    respondPermission: options => call(Side.RespondPermission, options),
    onStreamMessage: subscribe(Side.StreamMessage), onStreamMessageUpdate: subscribe(Side.StreamMessageUpdate),
    onStreamMetaChanged: subscribe(Side.StreamMetaChanged), onStreamStatus: subscribe(Side.StreamStatus),
    onStreamPermission: subscribe(Side.StreamPermission), onStreamPermissionResolved: subscribe(Side.StreamPermissionResolved),
  };
}
