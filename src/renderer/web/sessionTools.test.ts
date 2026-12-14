import { COWORK_TEMP_SESSION_ID_PREFIX, CoworkSessionStatusValue as Status } from '@shared/cowork/constants';
import { describe, expect, test, vi } from 'vitest';

import { CoworkTextExportFormat } from '@/components/cowork/sessionExport';
import type { CoworkMessage, CoworkSessionSummary } from '@/types/cowork';

import { AgentRole } from '../../web/agent/constants';
import { downloadBlob } from './files';
import { createSessionTools } from './sessionTools';

vi.mock('./files', () => ({ downloadBlob: vi.fn() }));

const rows: CoworkSessionSummary[] = ['old', 'new', 'other'].map((id, index) => ({
  id, title: ['Pinned 5%', 'New 5%', '50'][index], scheduledTaskId: null,
  status: index === 1 ? Status.Running : Status.Completed, pinned: index === 0,
  updatedAt: index + 1, createdAt: index, agentId: index === 2 ? 'writer' : 'main',
}));

const history: CoworkMessage[] = [
  { id: 'a', type: AgentRole.User, content: '5% task', timestamp: 1 },
  { id: 'b', type: AgentRole.Assistant, content: 'hidden 5%', timestamp: 2, metadata: { isThinking: true } },
  { id: 'c', type: 'tool_result', content: '5%', timestamp: 3 },
  { id: 'd', type: AgentRole.Assistant, content: '**Done** 5%', timestamp: 4 },
];

function setup() {
  const list = vi.fn(async ({ agentId }: { agentId?: string }) => ({
    sessions: rows.filter(row => !agentId || row.agentId === agentId),
  }));
  const get = vi.fn(async (_id: string, _restore: false) => ({ session: { messages: history } }));
  return { api: createSessionTools(list, get), get };
}

describe('web session tools', () => {
  test('filters literal title matches before pagination and supports newest-first agent previews', async () => {
    const { api } = setup();
    const result = await api.listSessions({ searchQuery: ' 5% ', offset: 1, limit: 1 });
    expect(result.sessions.map(s => s.id)).toEqual(['new']);
    expect(result.hasMore).toBe(false);
    const recent = await api.listSessions({ agentId: 'main', pinnedFirst: false });
    expect(recent.sessions.map(s => s.id)).toEqual(['new', 'old']);
  });

  test('combines sidebar constraints including pinned and empty session IDs', async () => {
    const { api } = setup();
    expect((await api.listFilteredSessions({ pinnedOnly: true })).sessions).toEqual([rows[0]]);
    expect((await api.listFilteredSessions({ sessionIds: [] })).sessions).toEqual([]);
    expect((await api.listFilteredSessions({
      statuses: [Status.Completed], updatedSince: 2, sessionIds: ['new', 'other'],
    })).sessions).toEqual([rows[2]]);
  });

  test('search reports only the newest visible hit per task and never restores approvals', async () => {
    const { api, get } = setup();
    const result = await api.searchSessionContent({ query: '5%', agentId: 'main', limit: 1 });
    expect(result.results).toMatchObject([{ match: {
      sessionId: 'new', messageId: 'd', matchCount: 2, snippet: 'Done 5%', highlightStart: 5,
    } }]);
    expect(get.mock.calls.every(([, restore]) => restore === false)).toBe(true);
  });

  test('the message rail waits for a saved session ID before reading history', async () => {
    const { api, get } = setup();
    expect((await api.getSessionMessageRailIndex(COWORK_TEMP_SESSION_ID_PREFIX + '1')).items).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test('conversation search and rail preserve absolute offsets in a mixed timeline', async () => {
    const { api } = setup();
    const first = await api.getSessionSearchMessages({ sessionId: 'old', limit: 2 });
    expect(first.messages.map(m => m.absoluteMessageIndex)).toEqual([0]);
    const last = await api.getSessionSearchMessages({ sessionId: 'old', cursor: first.nextCursor });
    expect(last.messages.map(m => m.absoluteMessageIndex)).toEqual([3]);
    expect(last.nextOffset).toBe(4);
    expect((await api.getSessionMessageRailIndex('old')).items.map(row => row.messageOffset)).toEqual([0, 3]);
    expect((await api.getSessionMessages({ sessionId: 'old', offset: 2, limit: 1 })).messages).toEqual([history[2]]);
  });

  test.each(Object.values(CoworkTextExportFormat))('exports the original %s payload as a browser download', async format => {
    const { api } = setup();
    const content = '中文正文';
    const defaultFileName = '任务.' + format;
    await api.exportSessionText({ content, fileExtension: format, defaultFileName });
    const calls = vi.mocked(downloadBlob).mock.calls;
    const [blob, name] = calls[calls.length - 1];
    expect(name).toBe(defaultFileName);
    expect(await blob.text()).toBe(content);
  });
});
