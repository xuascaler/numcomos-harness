import { AgentId } from '@shared/agent/constants';
import {
  COWORK_MESSAGE_PAGE_SIZE, COWORK_SEARCH_HISTORY_MAX_MESSAGE_CONTENT_CODE_UNITS, COWORK_SEARCH_MESSAGE_PAGE_MAX_SIZE,
  COWORK_SEARCH_MESSAGE_PAGE_SIZE, COWORK_SESSION_PAGE_SIZE, COWORK_TEMP_SESSION_ID_PREFIX, CoworkSessionStatusValue as Status,
} from '@shared/cowork/constants';
import type { CoworkSessionContentMatch } from '@shared/cowork/search';
import { COWORK_SESSION_FILTER_DEFAULT_LIMIT, COWORK_SESSION_FILTER_MAX_IDS } from '@shared/cowork/sessionFilter';

import { type Message, Route, type Session, type SessionPage } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import type { AgentSession } from '../../web/agent/constants';
import type { CoworkMessage, CoworkSessionSummary } from '../types/cowork';
import { mergePending, pendingChat } from './enterpriseChat';

export const serverRoot = '/workspace';
type Row = Session & { updatedAt: number; pinOrder: number | null };
type Transcript = AgentSession & { messagesOffset: number; totalMessages: number };
type WindowPage = Row & { messages: Message[]; offset: number; total: number };
type Cowork = Window['electron']['cowork'];
type Methods = Pick<Cowork, 'listSessions' | 'listFilteredSessions' | 'searchSessionContent' |
  'getSessionMessages' | 'getSessionSearchMessages' | 'getSessionMessageRailIndex'>;
const count = (value: number) => Math.max(1, Math.min(500, Math.floor(value)));
const route = (id: string) => Route.sessions + '/' + encodeURIComponent(id) + '?renderer=1';

function summary(row: Row): CoworkSessionSummary {
  return { id: row.id, title: row.title, updatedAt: row.updatedAt, createdAt: row.updatedAt,
    pinned: row.pinOrder != null, pinOrder: row.pinOrder, cwd: serverRoot, agentId: AgentId.Main, scheduledTaskId: null,
    status: pendingChat(row.id) ? Status.Running : Status.Completed };
}

export async function catalog(host: EnterpriseHost, params: Record<string, string> = {}, ids?: string[]) {
  const path = Route.sessions + '?' + new URLSearchParams({ renderer: '1', ...params });
  const page: { items: Row[]; more: boolean; matches?: CoworkSessionContentMatch[] } =
    await (await host.request(path, ids ? { method: 'POST', body: JSON.stringify({ ids }) } : undefined)).json();
  return { success: true, sessions: page.items.map(summary), hasMore: page.more, matches: page.matches };
}

export async function transcript(host: EnterpriseHost, id: string): Promise<Transcript> {
  const pending = pendingChat(id);
  if (pending?.fresh) {
    const row = mergePending({ id, cwd: serverRoot, title: pending.prompt.slice(0, 48),
      updatedAt: Date.now(), running: true, messages: [] });
    return { ...row, messagesOffset: 0, totalMessages: row.messages.length };
  }
  const row: SessionPage & Row = await (await host.request(route(id))).json();
  const messagesOffset = row.skipped * 2;
  const messages = row.messages.map((m, index) => ({ ...m, messageId: id + '-' + (messagesOffset + index) }));
  const total = messagesOffset + messages.length;
  const result = { ...summary({ ...row, id }), running: !!pending, messages };
  // A stream may already have committed before its terminal frame reaches the browser.
  if (pending && pending.offset === total) mergePending(result);
  return { ...result, messagesOffset, totalMessages: messagesOffset + result.messages.length };
}

export function serverHistory(host: EnterpriseHost): Methods {
  async function read(id: string, offset: number, limit: number) {
    const messages: CoworkMessage[] = [];
    let total = 0;
    const pending = pendingChat(id);
    if (!id.startsWith(COWORK_TEMP_SESSION_ID_PREFIX) && !pending?.fresh) {
      // A restored scroll window may cover multiple bounded API pages.
      do {
        const start = offset + messages.length;
        const page: WindowPage = await (await host.request(route(id) + '&offset=' + start +
          '&limit=' + count(limit - messages.length))).json();
        total = page.total;
        page.messages.forEach((m, i) => messages.push({ id: id + '-' + (start + i), type: m.role,
          content: m.content, timestamp: page.updatedAt }));
        if (!page.messages.length) break;
      } while (messages.length < limit && offset + messages.length < total);
    }
    if (pending && total === pending.offset) {
      const row = mergePending({ id, title: '', updatedAt: Date.now(), running: true, messages: [] });
      for (const m of row.messages) {
        if (total >= offset && total < offset + limit) messages.push({ id: id + '-' + total,
          type: m.role, content: m.content, timestamp: row.updatedAt });
        total++;
      }
    }
    return { success: true, messages, offset, total, hasMore: offset + messages.length < total };
  }

  return {
    async listSessions({ searchQuery, offset = 0, limit = COWORK_SESSION_PAGE_SIZE, pinnedFirst = true } = {}) {
      return catalog(host, { offset: String(offset), limit: String(count(limit)),
        ...(searchQuery && { title: searchQuery }), ...(pinnedFirst && { pinnedFirst: '1' }) });
    },
    async listFilteredSessions({ sessionIds, statuses, updatedSince, pinnedOnly, limit = COWORK_SESSION_FILTER_DEFAULT_LIMIT }) {
      const page = await catalog(host, { limit: String(count(limit)), ...(updatedSince && { since: String(updatedSince) }),
        ...(pinnedOnly && { pinnedOnly: '1', pinnedFirst: '1' }) }, sessionIds?.slice(0, COWORK_SESSION_FILTER_MAX_IDS));
      return { success: true, sessions: page.sessions.filter(s => !statuses || statuses.includes(s.status)) };
    },
    async searchSessionContent({ query, limit = COWORK_SESSION_PAGE_SIZE }) {
      if (!query.trim()) return { success: true, results: [] };
      const page = await catalog(host, { matches: '1', q: query.slice(0, 128), limit: String(count(limit)) });
      return { success: true, results: (page.matches ?? []).map((match, i) => ({ session: page.sessions[i], match })) };
    },
    getSessionMessages: ({ sessionId, offset = 0, limit = COWORK_MESSAGE_PAGE_SIZE }) => read(sessionId, offset, limit),
    async getSessionSearchMessages({ sessionId, offset, limit = COWORK_SEARCH_MESSAGE_PAGE_SIZE, cursor }) {
      const start = offset ?? cursor?.rowId ?? 0;
      const page = await read(sessionId, start, Math.min(limit, COWORK_SEARCH_MESSAGE_PAGE_MAX_SIZE));
      const nextOffset = start + page.messages.length;
      const tail = page.messages[page.messages.length - 1];
      return { success: true, offset: start, total: page.total, nextOffset,
        nextCursor: tail ? { sortValue: nextOffset, createdAt: tail.timestamp, rowId: nextOffset } : cursor,
        messages: page.messages.map((m, i) => ({ id: m.id, type: m.type as Message['role'], timestamp: m.timestamp,
          content: m.content.slice(0, COWORK_SEARCH_HISTORY_MAX_MESSAGE_CONTENT_CODE_UNITS + 1), absoluteMessageIndex: start + i })) };
    },
    async getSessionMessageRailIndex(id) {
      if (id.startsWith(COWORK_TEMP_SESSION_ID_PREFIX) || pendingChat(id)?.fresh) return { success: true, items: [] };
      return { success: true, ...await (await host.request(route(id) + '&rail=1')).json() };
    },
  };
}
