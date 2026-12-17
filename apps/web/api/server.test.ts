import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

import { Action, Decision, EditorAction, Extension, ExtensionAction, GuidanceState, Office, onceSchedule, Progress, Role, Route, Specialist, State } from '../contract';
import { Palette, PluginAction, revisionKey } from '../uiPlugins';
import { type Agent, TurnCancelled } from './agent';
import { extensions } from './extensions';
import { officeBytes } from './office';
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

async function withAgent(confirmCancel = true, owner?: string, approval = false) {
  await close(api);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let stopped = false;
  const market = extensions(':memory:', [], [], async () => ({}));
  const prompts: string[] = [];
  const steers: string[] = [];
  const previewTools: boolean[] = [];
  const agent: Agent = {
    market,
    models: [config.model, 'alternate'], files: new Workspace(dir), mcp: [], instructions: '', syncSkills: () => {},
    snapshot: { version: 'test', tools: [], skills: undefined },
    create: async () => 'native', ready: () => true, close: async () => market.close(), remove: async () => ({}),
    cancel: async () => { stopped = true; release(); return { accepted: true }; },
    async *run(_native, prompt, _signal, _request, dispatch, accept, observe, _context, _model, meter, authorize, readOnly, options) {
      prompts.push(prompt);
      calls++;
      dispatch();
      accept();
      meter?.(120, 15);
      if (options?.preview) {
        previewTools.push(!!readOnly, await authorize!('workspace_read', {}), await authorize!('workspace_write', {}),
          await authorize!('mcp__test__echo', {}));
        yield '=edited & <safe>';
        return;
      }
      options?.steering?.connect((_id, text, settle) => {
        steers.push(text);
        settle(GuidanceState.delivered);
      });
      if (approval && !await authorize!('workspace_write', { name: 'run.txt', content: 'private' })) {
        yield 'denied';
        return;
      }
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
  return { start, prompts, steers, previewTools, calls: () => calls, finish: release };
}

test('UI releases stay atomic during streaming, survive restart and support rollback', async () => {
  const mock = await withAgent();
  const path = Route.uiPlugins;
  const chat = await mock.start();
  const manifest = { apiVersion: 1, id: 'brand', name: 'Brand', version: '1.0.0', appearance: { palette: Palette.teal } };
  const publish = { action: PluginAction.publish, manifest, revision: 0 };
  try {
    expect((await fetch(base + path)).status).toBe(401);
    expect((await post({ ...publish, manifest: { ...manifest, script: 'alert(1)' } }, path)).status).toBe(400);
    const first = await (await post(publish, path)).json();
    expect(first).toEqual({ canManage: true, revision: 1, items: [{ manifest, enabled: true }] });
    expect((await fetch(base + path + '?since=' + revisionKey(first), { headers })).status).toBe(204);
    expect((await post(publish, path)).status).toBe(409);
    expect((await post({ ...publish, revision: 1 }, path)).status).toBe(409);
    const next = { ...manifest, version: '1.1.0' };
    const result = await (await post({ ...publish, revision: 1, manifest: next }, path)).json();
    expect(result.items).toEqual([{ manifest: next, enabled: true, previous: manifest }]);
    expect(mock.calls()).toBe(1);
  } finally { mock.finish(); }
  expect(await chat.text()).toContain('second');
  await close(api);
  base = await listen(api = createBackend(config));
  expect((await get(path)).revision).toBe(2);
  const change = async (action: PluginAction, revision: number) => post({ action, revision, id: manifest.id }, path);
  expect((await (await change(PluginAction.disable, 2)).json()).items[0].enabled).toBe(false);
  expect((await (await change(PluginAction.rollback, 3)).json()).items).toEqual([{ manifest, enabled: false, latestVersion: '1.1.0' }]);
  expect((await change(PluginAction.rollback, 4)).status).toBe(409);
  expect((await (await change(PluginAction.enable, 4)).json()).items[0].enabled).toBe(true);
  expect((await (await change(PluginAction.remove, 5)).json()).items).toEqual([]);
});

test('branches copy a committed prefix, keep independent context and survive source deletion', async () => {
  const mock = await withAgent();
  mock.finish();
  const first = await mock.start();
  const id = JSON.parse((await first.text()).trim().split('\n').at(-1)!).id;
  await (await post({ id, prompt: 'later secret' })).text();
  expect((await post({ id, turn: 3 }, Route.fork)).status).toBe(409);
  const child = await (await post({ id, turn: 1 }, Route.fork)).json();
  expect(child.id).not.toBe(id);
  expect(await get(Route.sessions + '/' + child.id)).toHaveLength(2);
  expect((await fetch(base + Route.sessions + '/' + id, { method: 'DELETE', headers })).status).toBe(204);
  await (await post({ id: child.id, prompt: 'branch question' })).text();
  expect(mock.prompts.at(-1)).toContain('firstsecond');
  expect(mock.prompts.at(-1)).not.toContain('later secret');
  expect(await get(Route.sessions + '/' + child.id)).toHaveLength(4);
  expect((await post({ team: [Specialist.analyst, Specialist.analyst], prompt: 'invalid' })).status).toBe(400);
});

test('cancelling during parallel consultation stops before synthesis and invalidates approvals', async () => {
  const mock = await withAgent();
  try {
    const response = await post({ team: [Specialist.planner, Specialist.reviewer], prompt: 'parallel' });
    const id = response.headers.get('x-run-id')!;
    await expect.poll(() => mock.calls()).toBe(2);
    expect((await post({}, Route.runs + '/' + id + '/' + Action.cancel)).status).toBe(202);
    mock.finish();
    await response.text();
    expect((await get(Route.runs + '/' + id + '/events')).status).toBe(State.cancelled);
    expect(mock.calls()).toBe(2);
    expect(await get(Route.approvals)).toEqual([]);
  } finally { mock.finish(); }
});

test('approval API requires authentication, denies replay and does not persist tool arguments', async () => {
  const mock = await withAgent(true, undefined, true);
  mock.finish();
  const response = await mock.start();
  expect((await fetch(base + Route.approvals)).status).toBe(401);
  await expect.poll(async () => (await get(Route.approvals)).length).toBe(1);
  const [approval] = await get(Route.approvals);
  const steer = await fetch(base + Route.runs + '/' + approval.runId + '/' + Action.guidance, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': 'guide' }, body: JSON.stringify({ text: 'approve' }),
  });
  expect(steer.status).toBe(409);
  expect((await get(Route.approvals))[0].id).toBe(approval.id);
  const decision = { id: approval.id, runId: approval.runId, decision: Decision.deny };
  expect((await post(decision, Route.approvals)).status).toBe(204);
  expect((await post({ ...decision, decision: Decision.allow }, Route.approvals)).status).toBe(409);
  expect(await response.text()).toContain('denied');
  const log = await get(Route.runs + '/' + approval.runId + '/events');
  expect(JSON.stringify(log)).not.toContain('private');
  expect(await get(Route.approvals)).toEqual([]);
});

test('steering correlates receipts, rejects duplicate key changes and only commits delivered text once', async () => {
  const mock = await withAgent();
  const chat = await mock.start();
  const path = Route.runs + '/' + chat.headers.get('x-run-id') + '/' + Action.guidance;
  const send = (text: string, key = 'note') => fetch(base + path, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key }, body: JSON.stringify({ text }),
  });
  try {
    expect((await post({ text: 'missing key' }, path)).status).toBe(400);
    expect((await send(' ')).status).toBe(400);
    expect((await send('a'.repeat(2001))).status).toBe(400);
    expect((await (await send('use dates')).json()).status).toBe(GuidanceState.received);
    expect((await (await send('use dates')).json()).status).toBe(GuidanceState.delivered);
    expect((await send('different')).status).toBe(409);
  } finally { mock.finish(); }
  const frames = (await chat.text()).trim().split('\n').map(line => JSON.parse(line));
  expect(mock.steers).toEqual(['use dates']);
  expect(frames.flatMap(frame => frame.guidance?.status ?? [])).toEqual([GuidanceState.received, GuidanceState.delivered]);
  const session = Route.sessions + '/' + frames.at(-1).id;
  expect((await get(session))[0].content).toBe('hi\n\nuse dates');
  expect((await send('late','another')).status).toBe(409);
  expect((await send('use dates')).status).toBe(202);
  expect((await fetch(base + session, { method: 'DELETE', headers })).status).toBe(204);
  expect((await send('use dates')).status).toBe(409);
});

test('import preserves binary content and never overwrites duplicates', async () => {
  await withAgent();
  expect((await post({}, Route.folder + '?name=docs')).status).toBe(201);
  const url = base + Route.transfer + '?name=docs%2Fdata.bin';
  const bytes = Buffer.from([0,255,42]);
  const upload = (body: string | Uint8Array<ArrayBuffer>) => fetch(url, { headers, method: 'POST', body });
  expect(await (await upload(bytes)).json()).toEqual({ name: 'data.bin' });
  expect(await (await upload('other')).json()).toEqual({ name: 'data (1).bin' });
  expect(Buffer.from(await (await fetch(url, { headers })).arrayBuffer())).toEqual(bytes);
  expect((await fetch(base + Route.files + '?name=docs%2Fdata.bin', { headers })).status).toBe(413);
  expect(await get(Route.folder + '?name=docs')).toHaveLength(2);
});

test.each([
  [Office.word, 'word/document.xml', '<w:p/>', '<w:p><w:r><w:t>old</w:t></w:r><w:r><w:t>keep</w:t></w:r></w:p>'],
  [Office.slides, 'ppt/slides/slide1.xml', '<a:p>', '<a:p><a:r><a:t>old</a:t></a:r><a:r><a:t>keep</a:t></a:r>'],
  [Office.sheet, 'xl/worksheets/sheet1.xml', '<sheetData/>', '<sheetData><row r="1">' +
    '<c r="A1" t="inlineStr"><is><t>old</t></is></c><c r="B1"><f>1+1</f><v>2</v></c>' +
    '<c r="C1" t="inlineStr"><is><t>keep</t></is></c></row></sheetData>'],
])('checks %s evidence, preview isolation, confirmed output, conflicts and erasure', async (kind, part, marker, text) => {
  const mock = await withAgent();
  const name = 'private.' + kind;
  const path = base + Route.office + '?name=' + name;
  const parts = unzipSync(officeBytes(name));
  parts[part] = strToU8(strFromU8(parts[part]).replace(marker, text));
  const bytes = new Uint8Array(zipSync(parts));
  const save = (version: string) => fetch(path + '&revision=' + version, { method: 'POST', headers, body: bytes });
  const { revision } = await (await save('')).json();
  const target = kind === Office.sheet ? { page: 0, cell: 'A1' } : { page: 0, paragraph: 0, run: 0 };
  const input = { name, target, revision, instruction: 'rewrite', original: 'old' };
  const preview = (changes = {}, key = 'word') => fetch(base + Route.officePreview, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key }, body: JSON.stringify({ ...input, ...changes }),
  });
  expect((await post(input, Route.officePreview)).status).toBe(400);
  expect((await preview({ original: 'forged' })).status).toBe(409);
  expect((await preview({ target: { ...target, page: 99 } })).status).toBe(400);
  if (kind === Office.sheet) {
    expect((await preview({ target: { page: 0, cell: 'B1' }, original: '=1+1' })).status).toBe(400);
  }
  expect(mock.calls()).toBe(0);
  const result = await preview();
  expect(result.status).toBe(200);
  const proposal = await result.json();
  expect(proposal.evidence).toMatchObject({ name, target, revision });
  expect(proposal.evidence.digest).toMatch(/^[a-f0-9]{64}$/);
  expect((await (await preview()).json()).id).toBe(proposal.id);
  expect(mock.previewTools).toEqual([true, false, false, false]);
  expect(mock.prompts.map(p => JSON.parse(p))).toEqual([{ instruction: 'rewrite', source: 'old' }]);
  expect(new Uint8Array(await (await fetch(path, { headers })).arrayBuffer())).toEqual(bytes);
  const confirm = { id: proposal.id, replacement: proposal.replacement, revision };
  expect((await post({ ...confirm, replacement: 'changed' }, Route.officeApply)).status).toBe(409);
  const concurrent = await (await preview({}, 'other')).json();
  const saved = await post(confirm, Route.officeApply);
  expect(saved.status).toBe(200);
  const next = saved.headers.get('x-office-version')!;
  expect(next).not.toBe(revision);
  const xml = strFromU8(unzipSync(new Uint8Array(await saved.arrayBuffer()))[part]);
  expect(xml).toContain('=edited &amp; &lt;safe');
  expect(xml).toContain('keep');
  expect(xml).not.toContain('>old<');
  if (kind === Office.sheet) expect(xml).toContain('<f>1+1</f>');
  expect((await post(confirm, Route.officeApply)).status).toBe(409);
  expect((await post({ ...confirm, id: concurrent.id }, Route.officeApply)).status).toBe(409);
  expect((await preview({}, 'late')).status).toBe(409);
  expect((await fetch(path, { headers })).headers.get('x-office-version')).toBe(next);
  const events = await get(Route.runs + '/' + proposal.id + '/' + Action.events);
  expect(events.events.find((row: { kind: string }) => row.kind === Progress.applied).text).toContain(next);
  expect((await fetch(base + Route.sessions + '/' + events.session, { method: 'DELETE', headers })).status).toBe(204);
  const erased = (await get(Route.runs)).find((row: { id: string }) => row.id === proposal.id);
  expect(erased.prompt).toBe('');
  expect(erased.snapshot).not.toContain(name);
});

test('Office templates round-trip with revision checks and package validation', async () => {
  await withAgent();
  for (const extension of ['docx','xlsx','pptx']) {
    const path = base + Route.office + '?name=sample.' + extension;
    const blank = await fetch(path + '&new=1', { headers });
    expect(blank.status).toBe(200);
    const data = await blank.arrayBuffer();
    const save = (revision: string, body: ArrayBuffer | string) =>
      fetch(path + '&revision=' + revision, { method: 'POST', headers, body });
    expect((await save('', 'corrupt')).status).toBe(400);
    const { revision } = await (await save('', data)).json();
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect((await save('', data)).status).toBe(409);
    expect((await save('stale', data)).status).toBe(409);
    expect((await save(revision, data)).status).toBe(200);
    const saved = await fetch(path, { headers });
    expect(saved.headers.get('x-office-version')).toBe(revision);
    expect(Buffer.from(await saved.arrayBuffer())).toEqual(Buffer.from(data));
  }
});

test('native editor handles all formats, isolates checkpoints and detects an outdated save', async () => {
  await withAgent();
  const tab = '01234567-1234-4000-8000-000000000001';
  for (const kind of Object.values(Office)) {
    const name = 'sample.' + kind;
    const edit = async (action: string, data = Buffer.alloc(0), baseVersion = '', scope = tab) => {
      const params = new URLSearchParams({ name, action, tab: scope, baseVersion, revision: '1' });
      const res = await fetch(base + Route.editor + '?' + params, { headers, method: 'POST', body: new Uint8Array(data) });
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await edit(EditorAction.create)).toMatchObject({ success: true, value: { filePath: name } });
    const { value: file } = await edit(EditorAction.open);
    expect(file.readOnly).toEqual([]);
    const bytes = Buffer.from(file.bytes, 'base64');
    expect((await edit(EditorAction.checkpoint, bytes, file.version)).success).toBe(true);
    expect((await edit(EditorAction.open)).value.recovery.bytes).toBe(file.bytes);
    expect((await edit(EditorAction.open, undefined, '', tab.slice(0,-1) + '2')).value.recovery).toBeUndefined();
    expect(await edit(EditorAction.save, bytes, 'stale')).toMatchObject({ success: false });
    expect((await edit(EditorAction.save, bytes, file.version)).value.version).toBe(file.version);
    expect((await edit(EditorAction.open)).value.recovery).toBeUndefined();
  }
});

test('native inventory includes subdirectories and renaming cannot escape or overwrite files', async () => {
  await withAgent();
  await post({}, Route.folder + '?name=plans');
  await post({ name: 'plans/one.md', content: 'sample' }, Route.files);
  await post({ name: 'plans/two.md', content: 'original' }, Route.files);
  const rename = (name: string) => post({ filePath: 'plans/one.md', name }, Route.rename);
  expect((await rename('../escape.md')).ok).toBe(false);
  expect((await rename('two.md')).status).toBe(409);
  expect((await rename('three.md')).ok).toBe(true);
  expect(await get(Route.folder + '?recursive=1')).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'plans/three.md', modifiedAt: expect.any(Number) }),
  ]));
  expect((await get(Route.files + '?name=plans/two.md')).content).toBe('original');
});

test('native task edits preserve policy, disabled jobs stay idle and one-off jobs only run once', async () => {
  const mock = await withAgent();
  const input = { name: 'Report', prompt: 'test', zone: 'UTC', schedule: onceSchedule, at: Date.now() + 120000 };
  const { id } = await (await post({ ...input, readOnly: true, limits: { seconds: 45 } }, Route.tasks)).json();
  expect(id).toBeTruthy();
  expect((await post({ ...input, id, name: 'Revised' }, Route.tasks)).ok).toBe(true);
  await post({ id, enabled: false }, Route.tasks);
  const [task] = await get(Route.tasks);
  expect(task).toMatchObject({ enabled: 0, readOnly: 1, name: 'Revised' });
  expect(JSON.parse(task.limits).seconds).toBe(45);
  const db = new DatabaseSync(config.database);
  try {
    expect((await post({ id, enabled: true }, Route.tasks)).ok).toBe(true);
    db.prepare('UPDATE tasks SET due=? WHERE id=?').run(Date.now() - 50, id);
    mock.finish();
    await expect.poll(() => mock.calls(), { timeout: 4500 }).toBe(1);
    expect((await get(Route.tasks))[0].enabled).toBe(0);
    const page = await get(Route.taskHistory + '?taskId=' + id);
    expect(page.count).toBe(1);
    expect(page.rows[0].name).toBe('Revised');
  } finally { mock.finish(); db.close(); }
});

test('workbench detects concurrent edits and duplicate creation without losing server changes', async () => {
  await withAgent();
  const name = 'report.md';
  const create = () => post({ name, content: 'original', revision: null }, Route.files);
  const { revision } = await (await create()).json();
  expect(revision).toMatch(/^[0-9a-f]{64}$/);
  expect((await create()).status).toBe(409);
  const edit = (content: string) => post({ name, content, revision }, Route.files);
  expect((await edit('updated')).status).toBe(200);
  expect((await edit('stale')).status).toBe(409);
  const saved = await get(Route.files + '?name=' + name);
  expect(saved.content).toBe('updated');
  expect(saved.revision).not.toBe(revision);
});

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
  expect((await fetch(base + Route.uiPlugins, { headers: current })).status).toBe(403);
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
    db.prepare('INSERT INTO tasks(id,prompt,schedule,zone,due,status,result) VALUES(?,?,?,?,?,?,NULL)').run('t', 'sensitive', '* * * * *', 'UTC', 1, State.waiting);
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

test('extension changes require authentication and an idle runtime', async () => {
  const mock = await withAgent();
  const data = { kind: Extension.skill, action: ExtensionAction.install, name: 'test', content: 'demo', version: '1.0.0', revision: '' };
  expect((await fetch(base + Route.extensions)).status).toBe(401);
  const preview = await fetch(base + Route.skillPreview, { headers, method: 'POST', body: data.content });
  expect(await preview.json()).toMatchObject({ content: data.content });
  try {
    const response = await mock.start();
    expect((await post(data, Route.extensions)).status).toBe(409);
    mock.finish();
    await response.text();
    expect((await post(data, Route.extensions)).status).toBe(200);
    expect(await get(Route.extensions)).toMatchObject([{ name: data.name, enabled: true }]);
  } finally { mock.finish(); }
});

test('receipt lookup is authenticated, scoped to the chat key and never dispatches a second turn', async () => {
  const mock = await withAgent();
  const lookup = (key: string) => fetch(base + Route.submissions, { headers: { ...headers, 'Idempotency-Key': key } });
  try {
    expect((await fetch(base + Route.submissions)).status).toBe(401);
    expect((await lookup('missing')).status).toBe(404);
    const stream = await mock.start();
    const runId = stream.headers.get('X-Run-Id');
    await stream.body?.cancel();
    const active = await (await lookup('chat-key')).json();
    expect(active).toMatchObject({ id: runId, status: State.running, prompt: 'hi', history: { messages: [] } });
    expect((await lookup('wrong')).status).toBe(404);
    mock.finish();
    await expect.poll(async () => (await (await lookup('chat-key')).json()).status).toBe(State.done);
    const page = await get(Route.sessions + '/' + active.session + '?page=1');
    expect(page.messages).toHaveLength(2);
    expect(mock.calls()).toBe(1);
    await fetch(base + Route.sessions + '/' + active.session, { method: 'DELETE', headers });
    expect((await lookup('chat-key')).status).toBe(404);
  } finally { mock.finish(); }
});

test('disconnect leaves the agent running and the same key replays without redispatch', async () => {
  const mock = await withAgent();
  try {
    const response = await mock.start();
    const id = response.headers.get('x-run-id');
    await response.body?.cancel();
    const path = Route.runs + '/' + id + '/' + Action.events;
    const initial = await get(path);
    expect(response.headers.get('x-lobster-session')).toBe(initial.session);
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
  expect((await get(Route.sessions + '?offset=0&q=你好')).items).toEqual([{ id, title: 'hi' }]);
  expect((await get(Route.sessions + '?offset=1&q=HI')).items).toEqual([]);
  expect((await get(Route.sessions + '?q=%25')).items).toEqual([]);
  const path = Route.sessions + '/' + id;
  const previous = await get(path);
  expect(previous).toHaveLength(2);
  await (await post({ id, prompt: 'again' })).text();
  expect(requests[1].body.messages).toEqual([...previous, { role: Role.user, content: 'again' }]);
  expect(await get(path)).toHaveLength(4);
  expect((await fetch(base + path, { method: 'DELETE', headers })).status).toBe(204);
  expect((await get(Route.sessions)).items).toEqual([]);
});

test('the single-user login can identify its mode without disclosing runtime information', async () => {
  const status = await fetch(base + Route.auth);
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({ managed: false });
  expect((await fetch(base + Route.agent)).status).toBe(401);
});

test('renderer session identity, search, rename and pin survive restart without changing turns', async () => {
  const result = await post({ prompt: 'Web question' });
  const id = result.headers.get('x-lobster-session');
  expect(id).toBeTruthy();
  expect(await result.text()).toContain(JSON.stringify({ id }));
  const path = Route.sessions + '/' + id;
  expect((await post({ title: 'Renamed' }, path)).status).toBe(200);
  expect((await post({ pinned: true }, path)).status).toBe(200);
  expect((await post({ pinned: 'yes' }, path)).status).toBe(400);
  await close(api);
  base = await listen(api = createBackend(config));
  expect((await get(Route.sessions + '?renderer=1')).items[0]).toMatchObject({
    title: 'Renamed', pinOrder: expect.any(Number), updatedAt: expect.any(Number),
  });
  expect((await get(path + '?renderer=1')).messages[0].content).toBe('Web question');
  expect((await get(Route.sessions + '?matches=1&q=你好')).matches[0]).toMatchObject({
    sessionId: id, messageId: id + '-1', messageType: Role.assistant, snippet: '你好',
  });
  expect((await fetch(base + path, { method: 'DELETE', headers })).status).toBe(204);
  expect((await post({ pinned: false }, path)).status).toBe(404);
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
