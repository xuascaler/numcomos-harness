import { CoworkIpcChannel } from '@shared/cowork/constants';
import { afterEach, expect, test, vi } from 'vitest';

import { Action, EditorAction, Extension, ExtensionAction, Progress, Role, Route, State } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import { receipt, remember } from '../../../apps/web/ui/submission';
import { AgentEvent, AgentRoute } from '../../web/agent/constants';
import { McpRoute } from '../../web/mcp/constants';
import { OfficeRoute } from '../../web/office/constants';
import { FilesRoute, WORKSPACES_ROUTE } from '../../web/workspaces/constants';
import { enterpriseRequest } from './enterpriseApi';
import { frames, pendingChat, restore, submit } from './enterpriseChat';
import { serverHistory, transcript } from './enterpriseHistory';
import type { AgentEvent as Event } from './protocol';

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const key = other.replace(/-/g, '');
const client = (request: EnterpriseHost['request']): EnterpriseHost => {
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (name: string) => store.get(name), setItem: (name: string, value: string) => store.set(name, value),
    removeItem: (name: string) => store.delete(name),
  });
  return { request, scope: 'alice/instance', agent: true, model: 'test', open: vi.fn(),
    slot: vi.fn(), team: () => [], progress: vi.fn() };
};

afterEach(() => vi.unstubAllGlobals());

test('opening the tail and reading an earlier range do not fetch intervening turns or other sessions', async () => {
  const calls: string[] = [];
  const host = client(async path => {
    calls.push(path);
    const query = new URL(path, 'https://example.invalid').searchParams;
    if (query.has('pinnedFirst')) return Response.json({ items: [{ id, title: 'test', updatedAt: 1 }], more: true });
    if (query.has('offset')) return Response.json({ updatedAt: 1, total: 40002, offset: 1,
      messages: [{ role: Role.assistant, content: 'early' }] });
    return Response.json({ id, title: 'test', updatedAt: 1, skipped: 20000, next: 80000,
      messages: [{ role: Role.user, content: 'a' }, { role: Role.assistant, content: 'b' }] });
  });
  const tail = await transcript(host, id);
  expect(tail.messagesOffset).toBe(40000);
  expect(tail.totalMessages).toBe(40002);
  expect(tail.messages[1].messageId).toBe(id + '-40001');
  const api = serverHistory(host);
  expect(await api.listSessions({ limit: 10, offset: 30 })).toMatchObject({ hasMore: true });
  const earlier = await api.getSessionMessages({ sessionId: id, limit: 1, offset: 1 });
  expect(earlier.messages?.[0]).toMatchObject({ id: id + '-1', content: 'early' });
  expect(calls).toHaveLength(3);
});

test('reload renders the pending prompt and replays unseen fragments once without another POST', async () => {
  const events: Event[] = [];
  const host = client(async (path, init) => {
    expect(init?.method).toBeUndefined();
    if (path === Route.submissions) return Response.json({
      id: other, session: id, prompt: 'recover', status: State.running, history: { skipped: 0, messages: [] },
    });
    expect(path).toBe(Route.runs + '/' + other + '/events?after=0');
    return Response.json({ session: id, status: State.done, events: [
      { seq: 1, kind: Progress.text, text: 'one' }, { seq: 1, kind: Progress.text, text: 'one' },
      { seq: 2, kind: Progress.text, text: 'two' },
    ] });
  });
  remember(host.scope, key);
  const view = vi.fn(async (session: string) => {
    expect((await transcript(host, session)).messages[0]).toMatchObject({ content: 'recover', messageId: id + '-0' });
  });
  await restore(host, view, (_, event) => events.push(event));
  expect(view).toHaveBeenCalledOnce();
  expect(events.map(e => e.type)).toEqual([AgentEvent.Delta, AgentEvent.Delta, AgentEvent.Done]);
  expect(receipt(host.scope)).toBeUndefined();
  expect(pendingChat(id)).toBeUndefined();
});

test('native file saves preserve raw Markdown and a document handle is scoped to its account', async () => {
  const host = client(async (path, init) => {
    if (path === Route.files) {
      expect(JSON.parse(String(init?.body))).toEqual({ name: 'item.md', content: '# title', revision: 'original' });
      return Response.json({ revision: 'next' });
    }
    expect(new URL(path, 'https://example.invalid').searchParams.get('action')).toBe(EditorAction.open);
    return Response.json({ success: true, value: { version: 'v1' } });
  });
  const save = await enterpriseRequest(host, FilesRoute.Write + '?filePath=item.md&baseVersion=original',
    { method: 'POST', body: '# title' });
  expect(await save.json()).toMatchObject({ success: true, value: { version: 'next' } });
  const opened = await (await enterpriseRequest(host, OfficeRoute.Open + '?filePath=doc.docx')).json();
  const read = OfficeRoute.Read + '?sessionId=' + opened.value.sessionId;
  expect((await (await enterpriseRequest({ ...host, scope: 'bob' }, read)).json()).success).toBe(false);
  await enterpriseRequest(host, OfficeRoute.Release + '?sessionId=' + opened.value.sessionId);
  expect((await (await enterpriseRequest(host, read)).json()).success).toBe(false);
});

test('server MCP list uses installed entries and mutations carry the server revision', async () => {
  let enabled = true;
  const host = client(async (path, init) => {
    expect(path).toBe(Route.extensions);
    if (init?.body) {
      expect(JSON.parse(String(init.body))).toEqual({ name: 'docs', kind: Extension.mcp, revision: '1', action: ExtensionAction.disable });
      enabled = false;
    }
    return Response.json([{ name: 'docs', installed: true, kind: Extension.mcp, revision: '1', enabled }]);
  });
  const result = await enterpriseRequest(host, McpRoute.Enabled, { method: 'POST', body: JSON.stringify({ id: 'docs', enabled: false }) });
  expect((await result.json()).servers[0]).toMatchObject({ id: 'docs', enabled: false });
});

test('NDJSON handles partial UTF-8, adjacent frames and a final line without a newline', async () => {
  const content = new TextEncoder().encode('{"text":"你好"}\n{"text":"world"}\n{"id":"ok"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of content) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const output = [];
  for await (const item of frames(body)) output.push(item);
  expect(output).toEqual([{ text: '你好' }, { text: 'world' }, { id: 'ok' }]);
});

test('partial response recovers the missing suffix from run events without resubmission', async () => {
  const calls: string[] = [];
  const host = client(async (path, init) => {
    calls.push(path);
    if (path === Route.chat) {
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(key);
      return new Response('{"text":"a"}\n', { headers: { 'X-Lobster-Session': id, 'X-Run-Id': other } });
    }
    return Response.json({ session: id, status: State.done, events: [{ kind: Progress.text, text: 'abc', seq: 1 }] });
  });
  const events: Event[] = [];
  await submit(host, { submissionId: other, message: 'hello' }, async event => { events.push(event); });
  expect(calls).toEqual([Route.chat, Route.runs + '/' + other + '/' + Action.events + '?after=0']);
  expect(events.map(event => event.type)).toEqual([AgentEvent.Session, AgentEvent.Accepted, AgentEvent.Delta,
    AgentEvent.Delta, AgentEvent.Done]);
  expect(events.filter(event => event.type === AgentEvent.Delta).map(event => event.text).join('')).toBe('abc');
  expect(pendingChat(id)).toBeUndefined();
  expect(receipt(host.scope)).toBeUndefined();
});

test('foreign account receipt is discarded and privileged local operations never reach the server', async () => {
  const request = vi.fn();
  const host = client(request);
  remember('bob/instance', key);
  const view = vi.fn();
  await restore(host, view);
  expect(view).not.toHaveBeenCalled();
  for (const path of [WORKSPACES_ROUTE, AgentRoute.Config, '/api/local/shell', 'https://other.invalid/api/chat']) {
    const result = await enterpriseRequest(host, path, { method: 'POST', body: '{}' });
    expect(result.ok).toBe(false);
  }
  expect(request).not.toHaveBeenCalled();
});

test('fork uses the selected server turn across paginated history', async () => {
  const host = client(async (path, init) => {
    if (path === Route.fork) {
      expect(JSON.parse(String(init?.body))).toEqual({ id, turn: 2 });
      return Response.json({ id: other });
    }
    expect(path).toBe(Route.sessions + '/' + id + '?renderer=1');
    return Response.json({ id, title: 'Hello', updatedAt: 1, pinOrder: null, next: 2, skipped: 20,
      messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] });
  });
  const result = await enterpriseRequest(host, AgentRoute.Advanced, { method: 'POST', body: JSON.stringify({
    action: CoworkIpcChannel.ForkSession, sessionId: id, forkedFromMessageId: id + '-3',
  }) });
  expect(await result.json()).toEqual({ success: true, forkId: other });
});
