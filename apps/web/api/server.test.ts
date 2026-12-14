import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, expect, test } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

import { Action, Progress, Role, Route, State } from '../contract';
import { type Agent, TurnCancelled } from './agent';
import { createBackend } from './server';
import { Workspace } from './workspace';

const token = 'x'.repeat(40);
const headers = { authorization: 'Bearer ' + token };
const config = { token, key: 'private', model: 'test', database: '', endpoint: '' };
let dir: string;
let api: Server;
let upstream: Server;
let base: string;
let requests: { auth?: string; body: Record<string, unknown> }[];

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  server.close();
  await once(server, 'close');
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lobster-test-'));
  config.database = join(dir, 'test.sqlite');
  requests = [];
  upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ auth: req.headers.authorization, body });
    if (!body.stream) return void res.end('{"result":1}');
    res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n');
    if (body.messages.at(-1).content === 'fail') return void res.end();
    res.end('data: [DONE]\n\n');
  });
  config.endpoint = await listen(upstream);
  base = await listen(api = createBackend(config));
});

afterEach(async () => {
  await close(api);
  await close(upstream);
  rmSync(dir, { recursive: true });
});

const post = (data: unknown, path: string = Route.chat) =>
  fetch(base + path, { method: 'POST', headers, body: JSON.stringify(data) });
const get = async (path: string) => (await fetch(base + path, { headers })).json();

async function withAgent(confirmCancel = true, owner?: string) {
  await close(api);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let stopped = false;
  const agent: Agent = {
    models: [config.model, 'alternate'], files: new Workspace(dir), mcp: [], instructions: '', syncSkills: () => {},
    snapshot: { version: 'test', tools: [], skills: undefined },
    create: async () => 'native', ready: () => true, close: async () => {}, remove: async () => ({}),
    cancel: async () => { stopped = true; release(); return { accepted: true }; },
    async *run(_native, _prompt, _signal, _request, dispatch, accept, observe, _context, _model, meter) {
      calls++;
      dispatch();
      accept();
      meter?.(120, 15);
      observe('workspace_write', { name: 'run.txt', content: 'snapshot' });
      yield 'first';
      await gate;
      if (stopped && !confirmCancel) throw new Error('Lost contact');
      if (stopped) throw new TurnCancelled();
      yield 'second';
    },
  };
  base = await listen(api = createBackend({ ...config, owner }, false, agent));
  const start = () => fetch(base + Route.chat, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': 'chat-key' }, body: JSON.stringify({ prompt: 'hi' }),
  });
  return { start, calls: () => calls, finish: release };
}

test('managed worker accepts only its assigned account and current generation', async () => {
  await withAgent(true, 'alice');
  const own = { ...headers, 'x-runtime-owner': 'alice' };
  expect((await fetch(base + Route.control, { headers })).status).toBe(403);
  const boot = await (await fetch(base + Route.control, { headers: own })).json();
  expect(boot.owner).toBe('alice');
  const current = { ...own, 'x-runtime-generation': boot.generation };
  const wrong = { ...current, 'x-runtime-owner': 'bob' };
  expect((await fetch(base + Route.files, { headers: wrong })).status).toBe(403);
  const stale = { ...own, 'x-runtime-generation': 'previous' };
  expect((await fetch(base + Route.control, { headers: stale, method: 'POST' })).status).toBe(409);
  expect((await fetch(base + Route.control, { headers: current, method: 'PUT', body: '[]' })).status).toBe(200);
  expect((await fetch(base + Route.control, { headers: current, method: 'POST' })).status).toBe(200);
  expect((await fetch(base + Route.files, { headers: current })).status).toBe(200);
});

test('managed scheduling respects pause and reports usage without prompts or secrets', async () => {
  const mock = await withAgent(true, 'alice');
  const own = { ...headers, 'x-runtime-owner': 'alice' };
  const boot = await (await fetch(base + Route.control, { headers: own })).json();
  const current = { ...own, 'x-runtime-generation': boot.generation };
  const sync = (id: string, pause: boolean) => fetch(base + Route.control, {
    headers: { ...current, 'x-paused': pause ? '1' : '0', 'x-model-id': id }, method: 'PUT', body: '[]',
  });
  const tick = async () => (await fetch(base + Route.control, { headers: current, method: 'POST' })).json();
  const db = new DatabaseSync(config.database);
  try {
    expect((await sync('forbidden', false)).status).toBe(409);
    expect((await sync('alternate', true)).status).toBe(200);
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,NULL)').run('t', 'sensitive', '* * * * *', 'UTC', 1, State.waiting);
    expect((await tick()).paused).toBe(true);
    expect(mock.calls()).toBe(0);
    await sync('alternate', false);
    expect((await tick()).paused).toBe(false);
    expect((await fetch(base + Route.restart, { headers: current, method: 'POST' })).status).toBe(409);
    mock.finish();
    await expect.poll(() => db.prepare('SELECT status FROM task_runs').get()?.status).toBe(State.done);
    await sync('test', true);
    const { metrics } = await tick();
    expect(metrics.usage).toEqual([{ model: 'alternate', input: 120, output: 15, calls: 1 }]);
    expect(metrics.recent[0].status).toBe(State.done);
    expect(JSON.stringify(metrics)).not.toContain('sensitive');
    expect(JSON.stringify(metrics)).not.toContain(token);
  } finally {
    mock.finish();
    db.close();
  }
});

test('disconnect leaves the agent running and the same key replays without redispatch', async () => {
  const mock = await withAgent();
  try {
    const response = await mock.start();
    const id = response.headers.get('x-run-id');
    await response.body?.cancel();
    const path = Route.runs + '/' + id + '/' + Action.events;
    const initial = await get(path);
    expect(initial.status).toBe(State.running);
    expect((await get(Route.agent)).active).toBe(1);
    const reconnect = await mock.start();
    expect(reconnect.headers.get('x-run-id')).toBe(id);
    mock.finish();
    expect(await reconnect.text()).toContain('second');
    const tail = await get(path + '?after=' + initial.events.at(-1).seq);
    expect(tail.status).toBe(State.done);
    expect(tail.events[0]).toMatchObject({ kind: Progress.text, text: 'second' });
    expect(mock.calls()).toBe(1);
    expect((await get(Route.sessions)).items).toHaveLength(1);
    const artifact = initial.events.find((item: { kind: string }) => item.kind === Progress.artifact);
    const file = Route.runs + '/' + id + '/files/' + JSON.parse(artifact.text).fileId;
    await post({ name: 'run.txt', content: 'changed' }, Route.files);
    expect((await get(file)).content).toBe('snapshot');
    await fetch(base + Route.sessions + '/' + tail.session, { method: 'DELETE', headers });
    expect((await fetch(base + file, { headers })).status).toBe(404);
    expect((await get(path)).events).toEqual([]);
  } finally { mock.finish(); }
});

test('a cancellation request without confirmation requires review', async () => {
  const mock = await withAgent(false);
  try {
    const response = await mock.start();
    const path = Route.runs + '/' + response.headers.get('x-run-id');
    await post({}, path + '/' + Action.cancel);
    await response.text();
    expect((await get(path + '/' + Action.events)).status).toBe(State.review);
    expect((await post({}, path + '/' + Action.acknowledge)).status).toBe(204);
    expect((await get(path + '/' + Action.events)).status).toBe(State.archived);
    expect(mock.calls()).toBe(1);
  } finally { mock.finish(); }
});

test('manual trigger requires a key, deduplicates and records confirmed cancellation', async () => {
  const mock = await withAgent();
  try {
    const { id } = await (await post({ prompt: 'demo', zone: 'UTC', schedule: '0 0 1 1 *' }, Route.tasks)).json();
    const path = Route.tasks + '/' + id + '/runs';
    expect((await post({}, path)).status).toBe(400);
    const trigger = () => fetch(base + path, { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'retry' } });
    const run = await (await trigger()).json();
    expect(await (await trigger()).json()).toEqual(run);
    expect((await post({}, Route.runs + '/' + run.id + '/' + Action.cancel)).status).toBe(202);
    expect((await get(path))[0].status).toBe(State.cancelled);
    expect(mock.calls()).toBe(1);
    expect((await get(Route.sessions)).items).toHaveLength(0);
  } finally { mock.finish(); }
});

test('protects history and model access, allows probes and rejects invalid requests', async () => {
  for (const path of [Route.sessions, Route.completions, Route.models, Route.chat]) {
    expect((await fetch(base + path)).status).toBe(401);
  }
  for (const path of [Route.live, Route.ready]) expect((await fetch(base + path)).status).toBe(200);
  expect((await post({ prompt: ' ' })).status).toBe(400);
  expect((await post({ prompt: 'a', id: 'unknown' })).status).toBe(404);
  expect((await post({ prompt: 'a'.repeat(1100000) })).status).toBe(413);
  expect(requests).toHaveLength(0);
});

test('commits complete turns across restarts and deletes history', async () => {
  const result = (await (await post({ prompt: 'hi' })).text()).trim().split('\n').map(s => JSON.parse(s));
  expect(result[0]).toEqual({ text: '你好' });
  const { id } = result[1];
  await close(api);
  base = await listen(api = createBackend(config));
  expect((await get(Route.sessions)).items).toEqual([{ id, title: 'hi' }]);
  const path = Route.sessions + '/' + id;
  const previous = await get(path);
  expect(previous).toHaveLength(2);
  await (await post({ id, prompt: 'again' })).text();
  expect(requests[1].body.messages).toEqual([...previous, { role: Role.user, content: 'again' }]);
  expect(await get(path)).toHaveLength(4);
  expect((await fetch(base + path, { method: 'DELETE', headers })).status).toBe(204);
  expect((await get(Route.sessions)).items).toEqual([]);
});

test('does not commit partial responses', async () => {
  expect(await (await post({ prompt: 'fail' })).text()).toContain('"error":true');
  expect((await get(Route.sessions)).items).toEqual([]);
});

test('desktop gateway pins model and uses server credentials without persisting requests', async () => {
  const input = { model: config.model, messages: [{ role: Role.user, content: 'hello' }], tools: [] };
  expect((await get(Route.models)).data[0].id).toBe(config.model);
  expect((await post({ ...input, model: 'other' }, Route.completions)).status).toBe(400);
  expect(await (await post(input, Route.completions)).json()).toEqual({ result: 1 });
  expect(requests[0]).toEqual({ auth: 'Bearer private', body: input });
  expect(await (await post({ ...input, stream: true }, Route.completions)).text()).toContain('[DONE]');
  expect((await get(Route.sessions)).items).toEqual([]);
});

test('deployment service selectors match pods and SQLite has a single writer', () => {
  const docs = parseAllDocuments(readFileSync('deploy/k8s.yaml', 'utf8')).map(doc => doc.toJS());
  const compose = parse(readFileSync('compose.yaml', 'utf8'));
  const images = parse(readFileSync('deploy/kustomization.yaml', 'utf8')).images;
  for (const { name } of images) {
    const matches = docs.filter(d => d.metadata.name === name);
    const svc = matches.find(d => d.kind === 'Service');
    const deployment = matches.find(d => d.kind === 'Deployment').spec;
    expect(svc.spec.selector).toEqual(deployment.template.metadata.labels);
    expect(compose.services[name]).toBeDefined();
    if (name === 'lobster-api') {
      expect(deployment.replicas).toBe(1);
      expect(deployment.strategy.type).toBe('Recreate');
    }
  }
});
