import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { WebModelStorage } from '../../shared/localWeb/models';
import { McpAuthMode } from '../../shared/mcp/auth';
import { McpRoute, WebMcpTransport } from '../mcp/constants';
import { createWorkspaces } from '../workspaces/api';
import { createAgentApi } from './api';
import { AgentRole, AgentRoute } from './constants';
import { WebCoordinator } from './coordinator';

const password = 'test-only-password';
const model = 'vendor/same';
const fixture = (path: string, body?: object) => new Request('http://localhost' + path,
  body ? { method: 'POST', body: JSON.stringify(body) } : {});
const setup = (baseUrl: string) => ({
  storagePassword: password, model, defaultProvider: 'custom_0',
  providers: {
    custom_0: { baseUrl: baseUrl + '/first/v1', apiKey: 'first-fixture-key', models: [{ id: model }] },
    custom_1: { baseUrl: baseUrl + '/second/v1', apiKey: 'second-fixture-key', models: [{ id: model, supportsImage: true }] },
  },
});

function temp() {
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('OPENAI_MODEL', '');
  vi.stubEnv('OPENAI_BASE_URL', 'http://localhost/v1');
  return realpathSync(mkdtempSync(join(tmpdir(), 'lobster-provider-')));
}

test('unlocking one agent restores encrypted MCP and model settings across its service only', async () => {
  const directory = temp();
  const coordinator = new WebCoordinator();
  const sharedDataDir = join(directory, 'main');
  const open = (agentId: string) => createAgentApi(directory, {
    agentId, coordinator, sharedDataDir, preferencesDir: directory, dataDir: join(directory, agentId),
  });
  let a = open('main');
  let b = open('other');
  try {
    expect((await a(fixture(AgentRoute.Config, setup('https://example.test')))).ok).toBe(true);
    expect((await b(fixture(McpRoute.Create, { data: {
      name: 'Test', url: 'https://example.test/mcp', transportType: WebMcpTransport.Http, auth: McpAuthMode.OAuth,
    } }))).ok).toBe(true);
    const [entry] = (await (await a(fixture(McpRoute.List))).json()).servers;
    expect(entry.enabled).toBe(true);
    expect((await a(fixture(McpRoute.Enabled, { id: entry.id, enabled: false }))).ok).toBe(true);
    await a.close();
    await b.close();
    b = open('other');
    a = open('main');
    expect(await (await b(fixture(AgentRoute.Sessions))).json()).toMatchObject({ configured: false, storage: WebModelStorage.Locked });
    expect((await a(fixture(AgentRoute.Config, { unlockPassword: password }))).ok).toBe(true);
    expect((await (await b(fixture(McpRoute.List))).json()).servers[0]).toMatchObject({ id: entry.id, enabled: false });
    const settings = await (await b(fixture(AgentRoute.Sessions))).json();
    expect(settings.providers.custom_1.models[0].supportsImage).toBe(true);
    expect(JSON.stringify(settings)).not.toContain('fixture-key');
  } finally {
    await a.close();
    await b.close();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('DSH routes identical namespaced models to different authenticated endpoints', async () => {
  const directory = temp();
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push([req.url, req.headers.authorization, body.model]);
    const delta = { role: AgentRole.Assistant, content: 'Fixture OK' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ index: 0, delta, finish_reason: null as string | null }, { index: 0, delta: {}, finish_reason: 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  let api: ReturnType<typeof createWorkspaces> | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    api = createWorkspaces(join(directory, 'app'));
    const config = setup('http://127.0.0.1:' + address.port);
    expect((await api(fixture(AgentRoute.Config, config))).ok).toBe(true);
    for (const provider of Object.keys(config.providers)) {
      const response = await api(fixture(AgentRoute.Chat, { message: 'Respond in text.', model: provider + '/' + model }));
      expect(await response.text()).toContain('Fixture OK');
    }
    expect(received).toEqual([
      ['/first/v1/chat/completions', 'Bearer first-fixture-key', model],
      ['/second/v1/chat/completions', 'Bearer second-fixture-key', model],
    ]);
  } finally {
    await api?.close();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
