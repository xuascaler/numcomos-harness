import {
  COWORK_MESSAGE_PAGE_SIZE, COWORK_SEARCH_HISTORY_MAX_MESSAGE_CONTENT_CODE_UNITS,
  COWORK_SEARCH_MESSAGE_PAGE_MAX_SIZE, COWORK_SEARCH_MESSAGE_PAGE_SIZE, COWORK_SESSION_PAGE_SIZE, COWORK_TEMP_SESSION_ID_PREFIX,
} from '@shared/cowork/constants';
import { COWORK_RAIL_TOOLTIP_PREVIEW_MAX_LENGTH, getCoworkRailPreview } from '@shared/cowork/rail';
import type { CoworkSearchMessage } from '@shared/cowork/search';
import { buildSearchSnippet } from '@shared/cowork/searchSnippet';
import {
  COWORK_SESSION_FILTER_DEFAULT_LIMIT, COWORK_SESSION_FILTER_MAX_IDS, COWORK_SESSION_FILTER_MAX_LIMIT,
  type CoworkSessionFilterQuery,
} from '@shared/cowork/sessionFilter';

import { CoworkTextExportFormat } from '@/components/cowork/sessionExport';
import type { CoworkMessage, CoworkSessionContentSearchItem, CoworkSessionSummary } from '@/types/cowork';

import { AgentRole } from '../../web/agent/constants';
import { downloadBlob } from './files';

type Cowork = Window['electron']['cowork'];
type SessionOptions = NonNullable<Parameters<Cowork['listSessions']>[0]>;
type ListSessions = (options: SessionOptions) => Promise<{ sessions: CoworkSessionSummary[] }>;
type GetSession = (id: string, restoreApproval: false) => Promise<{ session: { messages: CoworkMessage[] } }>;
const newest = (a: CoworkSessionSummary, b: CoworkSessionSummary) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
const positive = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
const SEARCH_BATCH = 4;

function searchable(message: CoworkMessage): message is CoworkMessage & { type: CoworkSearchMessage['type'] } {
  return (message.type === AgentRole.User || (message.type === AgentRole.Assistant && !message.metadata?.isThinking))
    && Boolean(message.content.trim());
}

export function createSessionTools(listSessions: ListSessions, getSession: GetSession) {
  // The web catalog is already fetched in full per agent. Apply predicates before slicing it.
  const catalog = async (agentId?: string) => (await listSessions({ agentId, limit: Number.MAX_SAFE_INTEGER })).sessions;
  const readMessages = async (id: string) => id.startsWith(COWORK_TEMP_SESSION_ID_PREFIX)
    ? [] : (await getSession(id, false)).session.messages;
  let searchGeneration = 0;
  return {
    async listSessions({ agentId, searchQuery, pinnedFirst = true, offset = 0, limit }: SessionOptions = {}) {
      const needle = searchQuery?.trim().toLowerCase();
      const all = await catalog(agentId);
      const matches = needle ? all.filter(row => row.title.toLowerCase().includes(needle)) : all;
      if (!pinnedFirst) matches.sort(newest);
      const start = Math.max(0, Math.floor(offset));
      const end = start + positive(limit, COWORK_SESSION_PAGE_SIZE);
      return { success: true, sessions: matches.slice(start, end), hasMore: matches.length > end };
    },

    async listFilteredSessions({ sessionIds, statuses, updatedSince, pinnedOnly, limit }: CoworkSessionFilterQuery) {
      const ids = sessionIds && new Set([...new Set(sessionIds.filter(Boolean))].slice(0, COWORK_SESSION_FILTER_MAX_IDS));
      const count = Math.min(positive(limit, COWORK_SESSION_FILTER_DEFAULT_LIMIT), COWORK_SESSION_FILTER_MAX_LIMIT);
      const matches = (await catalog()).filter(row => (!ids || ids.has(row.id))
        && (!statuses || statuses.includes(row.status))
        && (!pinnedOnly || row.pinned)
        && (updatedSince === undefined || !Number.isFinite(updatedSince) || row.updatedAt >= Math.floor(updatedSince)));
      matches.sort((a, b) => (pinnedOnly ? (b.pinOrder ?? -1) - (a.pinOrder ?? -1) : 0) || newest(a, b));
      return { success: true, sessions: matches.slice(0, count) };
    },

    async searchSessionContent({ query, agentId, limit }: Parameters<Cowork['searchSessionContent']>[0]) {
      const generation = ++searchGeneration;
      const needle = query.trim().toLowerCase();
      const results: CoworkSessionContentSearchItem[] = [];
      if (!needle) return { success: true, results };
      const sessions = (await catalog(agentId)).sort(newest);
      const max = positive(limit, COWORK_SESSION_PAGE_SIZE);
      // Do not fetch every transcript concurrently or restore any pending approvals.
      for (let i = 0; i < sessions.length && results.length < max; i += SEARCH_BATCH) {
        if (generation !== searchGeneration) break;
        const batch = sessions.slice(i, i + SEARCH_BATCH);
        const hits = await Promise.all(batch.map(async session => {
          const messages = await readMessages(session.id);
          const matches = messages.filter(searchable).filter(m => m.content.toLowerCase().includes(needle));
          const hit = matches[matches.length - 1];
          if (!hit) return;
          return { session, match: {
            sessionId: session.id, messageId: hit.id, messageType: hit.type, matchedAt: hit.timestamp,
            matchCount: matches.length, ...buildSearchSnippet(hit.content, query),
          } };
        }));
        for (const hit of hits) if (hit && results.length < max) results.push(hit);
      }
      return { success: true, results };
    },

    async getSessionMessages({ sessionId, offset = 0, limit }: Parameters<Cowork['getSessionMessages']>[0]) {
      const messages = await readMessages(sessionId);
      const start = Math.max(0, Math.floor(offset));
      const end = start + positive(limit, COWORK_MESSAGE_PAGE_SIZE);
      return { success: true, messages: messages.slice(start, end), offset: start, total: messages.length, hasMore: end < messages.length };
    },

    async getSessionSearchMessages({ sessionId, offset, limit, cursor }: Parameters<Cowork['getSessionSearchMessages']>[0]) {
      const all = await readMessages(sessionId);
      const start = Math.max(0, Math.floor(offset ?? cursor?.rowId ?? 0));
      const size = Math.min(positive(limit, COWORK_SEARCH_MESSAGE_PAGE_SIZE), COWORK_SEARCH_MESSAGE_PAGE_MAX_SIZE);
      const rows = all.slice(start, start + size);
      const messages: CoworkSearchMessage[] = [];
      rows.forEach((row, index) => {
        if (searchable(row)) messages.push({
          id: row.id, type: row.type, content: row.content.slice(0, COWORK_SEARCH_HISTORY_MAX_MESSAGE_CONTENT_CODE_UNITS + 1),
          timestamp: row.timestamp, absoluteMessageIndex: start + index,
        });
      });
      const nextOffset = start + rows.length;
      const tail = rows[rows.length - 1];
      const nextCursor = tail ? { sortValue: nextOffset, createdAt: tail.timestamp, rowId: nextOffset } : cursor;
      return { success: true, messages, offset: start, nextOffset, nextCursor, total: all.length };
    },

    async getSessionMessageRailIndex(id: string) {
      const all = await readMessages(id);
      return { success: true, items: all.flatMap((row, messageOffset) => searchable(row) ? [{
        messageId: row.id, type: row.type, timestamp: row.timestamp, sequence: null, messageOffset,
        preview: getCoworkRailPreview(row.content.slice(0, 2000), '', COWORK_RAIL_TOOLTIP_PREVIEW_MAX_LENGTH),
        contentLen: row.content.length,
      }] : []) };
    },

    async exportSessionText({ content, defaultFileName, fileExtension }: Parameters<Cowork['exportSessionText']>[0]) {
      const json = fileExtension === CoworkTextExportFormat.Json;
      const extension = json ? CoworkTextExportFormat.Json : CoworkTextExportFormat.Markdown;
      const type = json ? 'application/json' : 'text/markdown;charset=utf-8';
      const name = defaultFileName?.replace(/[\\/]/g, '_') || 'LobsterAI';
      downloadBlob(new Blob([content], { type }), name.endsWith('.' + extension) ? name : name + '.' + extension);
      return { success: true };
    },
  };
}
