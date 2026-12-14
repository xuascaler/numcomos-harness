import { WORD_EDITOR } from '@shared/office/editors';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { RENDERER_OFFICE_FORMATS } from '@/services/office/officeFormats';

import { OfficeFrame, OfficeRoute, type OnlineOfficeCall } from '../../../web/office/constants';
import { AGENT_HEADER, DIRECTORY_HEADER } from '../../../web/workspaces/constants';
import { bindAgent } from '../api';
import { runOnlineOffice } from './online';
import { officeHttp } from './transport';

const word = RENDERER_OFFICE_FORMATS.find(item => item.spec.id === WORD_EDITOR.id)!;
const read = WORD_EDITOR.agent.guidance.readTool;
const edit = WORD_EDITOR.agent.guidance.editTool;
const call: OnlineOfficeCall = {
  type: OfficeFrame.Call, request: { tool: read, requestId: 'read-1', args: { path: 'unrelated.docx' } },
  agentId: 'main', cwd: '/example/one', relative: 'reports/summary.docx',
};

beforeEach(() => {
  vi.stubGlobal('window', { electron: { artifact: { office: { [WORD_EDITOR.id]: {} } } } });
});

afterEach(() => {
  bindAgent(() => 'main');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('opening an unseen document uses the scheduled task directory even with an unrelated chat active', async () => {
  bindAgent(() => 'secondary', () => ({ agentId: 'secondary', cwd: '/example/two' }));
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    success: true, value: { filePath: call.relative, sessionId: 'new-session', bytes: '', version: 'one', readOnly: [] },
  })).mockResolvedValueOnce(Response.json({ success: true, value: null }));
  vi.stubGlobal('fetch', fetchMock);
  const handler = vi.fn(async request => {
    const opened = await officeHttp.open(request.args.path);
    expect(opened.success).toBe(true);
    return { content: [] };
  });
  vi.spyOn(word, 'loadAgent').mockResolvedValue(handler);
  await runOnlineOffice(call, new Map(), new AbortController().signal);
  expect(handler.mock.calls[0][0].args.path).toBe('/example/one/reports/summary.docx');
  await officeHttp.release('new-session');
  expect(fetchMock.mock.calls[0][0]).toBe(OfficeRoute.Open + '?' + new URLSearchParams({ filePath: call.relative }));
  for (const [, init] of fetchMock.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get(AGENT_HEADER)).toBe(call.agentId);
    expect(decodeURIComponent(headers.get(DIRECTORY_HEADER)!)).toBe(call.cwd);
  }
});

test('a scheduled write needs the original handle and cannot follow a reopen during module loading', async () => {
  const handler = vi.fn().mockResolvedValue({ content: [] });
  vi.spyOn(word, 'loadAgent').mockResolvedValue(handler);
  const file = '/example/one/reports/summary.docx';
  const sessions = new Map([['first', file]]);
  const { signal } = new AbortController();
  const frame = { ...call, handleId: 'first', request: {
    requestId: 'edit-1', tool: edit, args: { path: file, expectedRevision: 7 },
  } };
  const pending = runOnlineOffice(frame, sessions, signal);
  sessions.delete('first');
  sessions.set('second', file);
  expect((await pending).isError).toBe(true);
  expect((await runOnlineOffice({ ...frame, handleId: undefined }, sessions, signal)).isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
  expect((await runOnlineOffice({ ...frame, handleId: 'second' }, sessions, signal)).isError).toBeUndefined();
  expect(handler).toHaveBeenCalledWith(frame.request);
});
