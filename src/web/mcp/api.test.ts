import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { McpAuthMode, McpOAuthState } from '../../shared/mcp/auth';
import { credentialProtection, initialConfig, updateConfig } from '../agent/config';
import { createMcpApi } from './api';
import { launchSummary, MCP_HTTP, MCP_MASK, MCP_PREFIX, McpRoute, WebMcpTransport } from './constants';

let directory: string;
let api: ReturnType<typeof createMcpApi>;
const requestLoopback = fetch;
const secret = 'local-test-secret';
const data = {
  name: 'Lookup', url: 'https://example.com/mcp', transportType: MCP_HTTP,
  headers: { Authorization: 'Bearer ' + secret }, toolFilter: { include: ['find*'] },
};
const network = vi.fn(async (_url: URL, init: RequestInit) => {
  if (init.method !== 'POST') return new Response(null, { status: 405 });
  const message = JSON.parse(String(init.body));
  const { id, method } = message;
  if (id === undefined) return new Response(null, { status: 202 });
  const result = method === 'initialize'
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Demo', version: '1' } }
    : method === 'tools/list'
      ? { tools: ['find', 'hide'].map(name => ({ name, description: secret, inputSchema: { type: 'object' } })) }
      : { content: [{ type: 'text', text: 'ok ' + secret }] };
  return Response.json({ jsonrpc: '2.0', id, result });
});

beforeEach(async () => {
  directory = await mkdtemp(join(os.tmpdir(), 'web-mcp-'));
  vi.stubGlobal('fetch', network);
  api = createMcpApi(directory);
});
afterEach(async () => {
  api.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  network.mockClear();
  await rm(directory, { recursive: true, force: true });
});

const send = (route: string, body?: object) => api(new Request('http://localhost' + route,
  body ? { method: 'POST', body: JSON.stringify(body) } : {}));

const password = 'only-a-test-password';
function protect() {
  const config = updateConfig({ baseUrl: 'http://localhost/v1', model: 'mock', storagePassword: password }, undefined, directory);
  api.unlock(credentialProtection(config)!);
}
function unlock() {
  const config = updateConfig({ unlockPassword: password }, initialConfig(directory), directory);
  api.unlock(credentialProtection(config)!);
}

test('rejects mixed transports, arbitrary HTTP, URL credentials and unsafe headers before making any request', async () => {
  for (const invalid of [
    { transportType: WebMcpTransport.Stdio, command: 'example' }, { url: 'http://example.com/mcp' }, { url: 'file:///test' },
    { url: 'https://token@example.com/mcp' }, { url: 'https://example.com/mcp?token=abc' },
    { headers: { 'X-Lobster-Web': '1' } }, { headers: { Authorization: 'bad\nheader' } },
  ]) {
    expect((await send(McpRoute.Create, { data: { ...data, ...invalid } })).ok).toBe(false);
  }
  expect(network).not.toHaveBeenCalled();
});

test('real SDK exchanges use one endpoint, cached schemas, redacted credentials and tool filters', async () => {
  const result = await send(McpRoute.Create, { data });
  expect(result.ok).toBe(true);
  const { servers } = await result.json();
  expect(JSON.stringify(servers)).not.toContain(secret);
  expect(servers[0].headers.authorization).toBe(MCP_MASK);
  const calls = network.mock.calls.length;
  const tools = await api.listTools();
  expect(network.mock.calls).toHaveLength(calls);
  expect(tools).toHaveLength(1);
  expect(tools[0].name.startsWith(MCP_PREFIX)).toBe(true);
  expect(tools[0].description).not.toContain(secret);
  const { signal } = new AbortController();
  expect(await api.callTool(tools[0].name, {}, signal)).toBe('ok ' + MCP_MASK);
  for (const [url, init] of network.mock.calls) {
    expect(url.href).toBe(data.url);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + secret);
  }
  const change = await send(McpRoute.Update, { id: servers[0].id, data: { ...servers[0], url: 'https://other.example/mcp' } });
  expect(change.ok).toBe(false);
  api.close();
  expect((await readFile(join(directory, 'mcp.sqlite'))).includes(secret)).toBe(false);
  api = createMcpApi(directory);
  expect(await api.listTools()).toEqual([]);
  await expect(api.callTool(tools[0].name, {}, signal)).rejects.toThrow();
});

test('explicit loopback HTTP can be probed and disabled without exposing stale tool calls', async () => {
  const local = { ...data, url: 'http://127.0.0.1:8001/mcp' };
  const discovery = await (await send(McpRoute.Discover, { data: local })).json();
  expect(discovery.tools).toHaveLength(2);
  expect(await api.listTools()).toEqual([]);
  const { servers } = await (await send(McpRoute.Create, { data: local })).json();
  const [tool] = await api.listTools();
  await send(McpRoute.Enabled, { id: servers[0].id, enabled: false });
  await expect(api.callTool(tool.name, {}, new AbortController().signal)).rejects.toThrow();
  await send(McpRoute.Delete, { id: servers[0].id });
  expect((await (await send(McpRoute.List)).json()).servers).toEqual([]);
});

const program = [
  "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
  "  const { id, method, params } = JSON.parse(line);",
  "  if (id === undefined) return;",
  "  const result = method === 'initialize'",
  "    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'T', version: '1' } }",
  "    : method === 'tools/list'",
  "      ? { tools: [{name: 'check', description: process.env.CUSTOM_KEY, inputSchema: {type:'object'}}] }",
  "      : { content: [{ type: 'text', text: [process.cwd(), process.pid, process.env.CUSTOM_KEY, process.env.SHOULD_NOT_INHERIT].join('|') }] };",
  "  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
  "});",
].join('\n');

test('stdio launch is explicit, uses selected cwd, reuses its process and requires re-activation after restart', async () => {
  vi.stubEnv('SHOULD_NOT_INHERIT', 'private');
  api.close();
  const root = await mkdtemp(join(directory, 'cwd-'));
  api = createMcpApi(directory, () => root);
  const app = {
    name: 'Program', command: process.execPath, args: ['-e', program],
    env: { CUSTOM_KEY: secret }, transportType: WebMcpTransport.Stdio,
  };
  const confirmation = launchSummary(app);
  expect(confirmation).not.toContain(secret);
  expect((await send(McpRoute.Create, { data: app })).ok).toBe(false);
  expect((await send(McpRoute.Discover, { data: { ...app, command: 'modified' }, confirmation })).ok).toBe(false);
  const preview = await send(McpRoute.Discover, { data: app, confirmation });
  expect((await preview.json()).tools[0].description).toBe(MCP_MASK);
  expect(await api.listTools()).toEqual([]);
  const { servers } = await (await send(McpRoute.Create, { data: app, confirmation })).json();
  const saved = servers[0];
  expect(saved.env.CUSTOM_KEY).toBe(MCP_MASK);
  expect(JSON.stringify(saved)).not.toContain(secret);
  const [tool] = await api.listTools();
  const run = () => api.callTool(tool.name, {}, new AbortController().signal);
  const first = await run();
  expect(first.split('|')).toEqual([await realpath(root), expect.stringMatching(/^\d+$/), MCP_MASK, '']);
  expect(await run()).toBe(first);
  const modified = { ...saved, args: [...app.args, 'new'] };
  expect((await send(McpRoute.Update, { id: saved.id, data: modified, confirmation: launchSummary(modified) })).ok).toBe(false);
  await send(McpRoute.Enabled, { id: saved.id, enabled: false });
  await expect(run()).rejects.toThrow();
  expect((await send(McpRoute.Enabled, { id: saved.id, enabled: true })).ok).toBe(false);
  expect((await send(McpRoute.Enabled, { id: saved.id, enabled: true, confirmation })).ok).toBe(true);
  api.close();
  expect((await readFile(join(directory, 'mcp.sqlite'))).includes(secret)).toBe(false);
  api = createMcpApi(directory, () => root);
  expect(await api.listTools()).toEqual([]);
  expect((await (await send(McpRoute.List)).json()).servers[0].enabled).toBe(false);
  await expect(run()).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
});

test('a single unlock restores an approved local process and authenticated HTTP tools, respecting disabled state', async () => {
  protect();
  const app = {
    name: 'Protected', command: process.execPath, args: ['-e', program],
    env: { CUSTOM_KEY: secret }, transportType: WebMcpTransport.Stdio,
  };
  const result = await send(McpRoute.Create, { data: app, confirmation: launchSummary(app) });
  expect(result.ok).toBe(true);
  const [{ id }] = (await result.json()).servers;
  expect((await send(McpRoute.Create, { data })).ok).toBe(true);
  api.close();
  const stored = await readFile(join(directory, 'mcp.sqlite'));
  expect(stored.includes(secret)).toBe(false);
  expect(stored.includes(program)).toBe(false);
  api = createMcpApi(directory);
  expect(await api.listTools()).toEqual([]);
  expect((await send(McpRoute.Create, { data })).ok).toBe(false);
  unlock();
  const tools = await api.listTools();
  expect(tools).toHaveLength(2);
  for (const tool of tools) {
    const reply = await api.callTool(tool.name, {}, new AbortController().signal);
    expect(reply).not.toContain(secret);
    expect(reply).toContain(MCP_MASK);
  }
  expect((await send(McpRoute.Enabled, { id, enabled: false })).ok).toBe(true);
  api.close();
  api = createMcpApi(directory);
  unlock();
  expect(await api.listTools()).toHaveLength(1);
});

test('legacy SSE discovery and invocation use the announced same-origin POST endpoint', async () => {
  const sse = { ...data, transportType: WebMcpTransport.Sse, url: 'https://example.com/sse' };
  const encoder = new TextEncoder();
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const post = 'https://example.com/messages?sessionId=abc';
  const exchange = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.href === sse.url) {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode('event: endpoint\ndata: ' + post + '\n\n'));
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    const reply = await network(url, init);
    if (reply.status === 200) stream.enqueue(encoder.encode('event: message\ndata: ' + await reply.text() + '\n\n'));
    return new Response(null, { status: 202 });
  });
  vi.stubGlobal('fetch', exchange);
  expect((await send(McpRoute.Create, { data: sse })).ok).toBe(true);
  const [tool] = await api.listTools();
  expect(await api.callTool(tool.name, {}, new AbortController().signal)).toBe('ok ' + MCP_MASK);
  for (const [url, init] of exchange.mock.calls) {
    expect([sse.url, post]).toContain(url.href);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + secret);
  }
});

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('desktop OAuth PKCE callback validates state and exposes tools only after login', async () => {
  protect();
  let verifier = '';
  const token = 'oauth-test-secret';
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/mcp') {
      if (new Headers(init.headers).get('authorization') === 'Bearer ' + token) return network(url, init);
      return new Response(null, { status: 401 });
    }
    if (url.pathname.includes('oauth-authorization-server')) return Response.json({
      authorization_endpoint: 'https://example.com/sign-in', token_endpoint: 'https://example.com/token',
      registration_endpoint: 'https://example.com/registration',
    });
    if (url.pathname === '/registration') return Response.json({ client_id: 'test-app' });
    if (url.pathname === '/token') {
      verifier = new URLSearchParams(String(init.body)).get('code_verifier') ?? '';
      return Response.json({ token_type: 'Bearer', access_token: token });
    }
    return new Response(null, { status: 404 });
  });
  const { servers } = await (await send(McpRoute.Create, { data: { ...data, headers: {}, auth: McpAuthMode.OAuth } })).json();
  const { id } = servers[0];
  const states = async () => (await (await send(McpRoute.OAuthStatus)).json()).states[id];
  expect(await states()).toBe(McpOAuthState.RequiresAuthorization);
  expect(await api.listTools()).toEqual([]);
  const started = await (await send(McpRoute.OAuthBegin, { id })).json();
  const login = new URL(started.url);
  expect(login.searchParams.get('client_id')).toBe('test-app');
  expect(login.searchParams.get('code_challenge_method')).toBe('S256');
  const callback = new URL(login.searchParams.get('redirect_uri')!);
  expect(callback.hostname).toBe('127.0.0.1');
  callback.searchParams.set('code', 'test-code');
  callback.searchParams.set('state', 'wrong');
  expect((await requestLoopback(callback)).status).toBe(400);
  callback.searchParams.set('state', login.searchParams.get('state')!);
  expect((await requestLoopback(callback)).ok).toBe(true);
  const result = await send(McpRoute.OAuthFinish, { id });
  expect(result.ok).toBe(true);
  expect(verifier.length).toBeGreaterThanOrEqual(43);
  expect(await states()).toBe(McpOAuthState.Authorized);
  expect((await api.listTools()).length).toBe(1);
  api.close();
  api = createMcpApi(directory);
  unlock();
  expect(await states()).toBe(McpOAuthState.Authorized);
  const [tool] = await api.listTools();
  await api.callTool(tool.name, {}, new AbortController().signal);
  await send(McpRoute.OAuthLogout, { id });
  api.close();
  api = createMcpApi(directory);
  unlock();
  expect(await api.listTools()).toEqual([]);
  expect(await states()).toBe(McpOAuthState.RequiresAuthorization);
  api.close();
  expect((await readFile(join(directory, 'mcp.sqlite'))).includes(token)).toBe(false);
});
