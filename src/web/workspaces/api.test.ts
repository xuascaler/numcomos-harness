import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { makeSheetFixture } from '../../../tests/fixtures/sheet';
import { AgentId } from '../../shared/agent/constants';
import { AgentRoute } from '../agent/constants';
import { OfficeRoute } from '../office/constants';
import { ALL_TASKS_HEADER, TaskRoute, TaskSchedule } from '../tasks/constants';
import { createWorkspaces } from './api';
import { AGENT_HEADER, DIRECTORY_HEADER, DIRECTORY_ROUTE, DirectoryAction, FilesRoute, WORKSPACES_ROUTE } from './constants';

let sandbox: string;
let home: string;
let disk: string;
let api: ReturnType<typeof createWorkspaces>;
let second: string;

function call(route: string, agentId?: string, payload?: string | Buffer, method = payload === undefined ? 'GET' : 'POST', cwd?: string) {
  return api(new Request('http://localhost' + route, {
    method, headers: {
      ...(agentId ? { [AGENT_HEADER]: agentId } : {}),
      ...(cwd ? { [DIRECTORY_HEADER]: encodeURIComponent(cwd) } : {}),
    },
    body: typeof payload === 'string' ? payload : payload && new Uint8Array(payload),
  }));
}
function manage(data: object, method = 'POST') {
  return call(WORKSPACES_ROUTE, undefined, JSON.stringify(data), method);
}
const doc = (route: string, name: string) => route + '?filePath=' + encodeURIComponent(name);
const select = (dir: string, id = second) => manage({ id, workingDirectory: dir }, 'PATCH');
const validate = (dir: string) => call(DIRECTORY_ROUTE, second, JSON.stringify({ path: dir }));

beforeEach(async () => {
  sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lobster-workspaces-')));
  home = path.join(sandbox, 'home');
  disk = path.join(sandbox, 'Project A');
  await fs.mkdir(disk);
  api = createWorkspaces(home);
  const response = await manage({ id: AgentId.Main, name: 'Research' });
  second = (await response.json()).agent.id;
});
afterEach(async () => {
  await api.close();
  await fs.rm(sandbox, { recursive: true, force: true });
});

test('paths are configurable but data and registry IDs remain private, preserving archived files', async () => {
  expect(second).not.toBe(AgentId.Main);
  expect((await manage({ name: '   ' })).status).toBe(400);
  expect((await manage({ id: AgentId.Main }, 'DELETE')).status).toBe(403);
  expect((await manage({ id: AgentId.Main, enabled: false }, 'PATCH')).status).toBe(403);
  expect((await select(disk)).ok).toBe(true);
  expect((await call(doc(FilesRoute.Upload, 'notes.txt'), second, 'original')).ok).toBe(true);
  expect((await manage({ id: second, name: 'Editor', enabled: false, identity: 'Test' }, 'PATCH')).ok).toBe(true);
  expect((await call(FilesRoute.List, second)).status).toBe(403);
  await api.close();
  api = createWorkspaces(home);
  const { agents } = await (await call(WORKSPACES_ROUTE)).json();
  expect(agents).toMatchObject([{ id: AgentId.Main }, {
    id: second, name: 'Editor', enabled: false, identity: 'Test', workingDirectory: disk, configuredDirectory: disk,
  }]);
  expect((await manage({ id: second, enabled: true }, 'PATCH')).ok).toBe(true);
  expect((await call(FilesRoute.List, second)).ok).toBe(true);
  expect((await manage({ id: second }, 'DELETE')).ok).toBe(true);
  expect((await call(FilesRoute.List, second)).status).toBe(404);
  expect(await fs.readFile(path.join(disk, 'notes.txt'), 'utf8')).toBe('original');
  expect((await api.forAgent(second, new Request('http://localhost' + AgentRoute.Sessions))).status).toBe(404);
});

test('new agents inherit the project folder and see each other’s uploads but not their task IDs', async () => {
  const name = 'reports/notes.md';
  for (const id of [AgentId.Main, second]) {
    expect((await call(doc(FilesRoute.Upload, name), id, id)).ok).toBe(true);
  }
  const task = await call(TaskRoute.Create, second, JSON.stringify({
    title: 'Daily', prompt: 'Plan', schedule: TaskSchedule.Daily, time: '09:00',
  }));
  expect(task.ok).toBe(true);
  const { id } = (await task.json()).task;
  expect((await call(TaskRoute.Delete, AgentId.Main, JSON.stringify({ id }))).status).toBe(404);
  await api.close();
  api = createWorkspaces(home);
  expect((await (await call(TaskRoute.List)).json()).tasks).toHaveLength(0);
  expect((await (await call(TaskRoute.List, second)).json()).tasks).toHaveLength(1);
  const overview = await api(new Request('http://localhost' + TaskRoute.List, {
    headers: { [AGENT_HEADER]: AgentId.Main, [ALL_TASKS_HEADER]: '1' },
  }));
  expect((await overview.json()).tasks).toMatchObject([{ id, agentId: second }]);
  const download = doc(FilesRoute.Download, name);
  const first = await call(download);
  expect(await first.text()).toBe(AgentId.Main);
  const edit = doc(FilesRoute.Write, name) + '&baseVersion=' + first.headers.get('X-File-Version');
  const saved = await Promise.all([call(edit, second, 'New'), call(edit, AgentId.Main, 'Stale')]);
  expect(saved.map(result => result.status).sort()).toEqual([200, 409]);
  expect(await (await call(download, second)).text()).toBe('New');
  expect(await (await call(doc(FilesRoute.Download, 'reports/notes 2.md'))).text()).toBe(second);
  expect((await call(doc(FilesRoute.Rename, name) + '&name=new.md', second, '')).ok).toBe(true);
  expect((await call(doc(FilesRoute.Delete, 'reports/new.md'), second, '')).ok).toBe(true);
  expect((await call(download)).ok).toBe(false);
});

test('session directory overrides agent directory, clearing the setting restores the global project', async () => {
  const custom = path.join(disk, '协作');
  await fs.mkdir(custom);
  const { agent } = await (await manage({ name: 'writer', workingDirectory: custom })).json();
  expect(agent).toMatchObject({ workingDirectory: custom, configuredDirectory: custom });
  expect((await select(disk)).ok).toBe(true);
  expect(await (await validate('')).json()).toEqual({ path: disk });
  expect(await (await validate(custom)).json()).toEqual({ path: custom });
  const upload = doc(FilesRoute.Upload, 'report.txt');
  const download = doc(FilesRoute.Download, 'report.txt');
  expect((await call(upload, second, 'draft', 'POST', custom)).ok).toBe(true);
  expect((await call(download, second)).ok).toBe(false);
  expect(await (await call(download, agent.id)).text()).toBe('draft');
  expect(await fs.readFile(path.join(custom, 'report.txt'), 'utf8')).toBe('draft');
  const result = await (await select('')).json();
  expect(result.agent).toMatchObject({ configuredDirectory: '', workingDirectory: path.join(home, 'documents') });
  expect(await (await call(download, second, undefined, 'GET', custom)).text()).toBe('draft');
});

test('the desktop default project is recreated without importing old Agent folders', async () => {
  const old = path.join(home, 'workspaces', second, 'documents');
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, 'legacy.txt'), 'prior version');
  const project = path.join(sandbox, 'lobsterai', 'project');
  await api.close();
  api = createWorkspaces(home, undefined, undefined, project);
  const { agents } = await (await call(WORKSPACES_ROUTE)).json();
  expect(agents[1]).toMatchObject({ workingDirectory: project, configuredDirectory: '' });
  expect(await fs.readdir(project)).toEqual([]);
  expect(await fs.readFile(path.join(old, 'legacy.txt'), 'utf8')).toBe('prior version');
});

test('an explicit mount restricts all directory selectors to the canonical disk', async () => {
  const allowed = path.join(disk, 'workspace');
  const other = path.join(sandbox, 'outside');
  const link = path.join(disk, 'escape');
  await fs.mkdir(allowed);
  await fs.mkdir(other);
  await fs.symlink(other, link);
  await api.close();
  api = createWorkspaces(home, undefined, disk);
  expect(await (await validate('')).json()).toEqual({ path: disk });
  expect((await select(allowed)).ok).toBe(true);
  for (const dir of [other, link, home, path.join(disk, '..'), 'relative']) {
    expect((await validate(dir)).status).toBe(400);
    expect((await select(dir)).status).toBe(400);
    expect((await call(FilesRoute.List, second, undefined, 'GET', dir)).status).toBe(403);
  }
  expect(await (await validate('')).json()).toEqual({ path: allowed });
  expect((await call(doc(FilesRoute.Upload, 'local.txt'), second, 'local')).ok).toBe(true);
  expect(await fs.readFile(path.join(allowed, 'local.txt'), 'utf8')).toBe('local');
  expect(await fs.readdir(other)).toEqual([]);
});

test('never creates a missing user-selected directory or exposes the application state', async () => {
  const missing = path.join(disk, 'missing');
  const file = path.join(disk, 'plain.txt');
  const skills = path.join(home, 'skills');
  await fs.writeFile(file, 'original');
  await fs.mkdir(skills);
  for (const dir of [home, skills, sandbox, path.join(home, 'agent'), path.join(home, 'workspaces'), missing, file, 'relative']) {
    expect((await validate(dir)).status).toBe(400);
    expect((await select(dir)).status).toBe(400);
  }
  expect(await fs.readdir(disk)).toEqual(['plain.txt']);
});

test('rejects path traversal, symlinked subtrees, hidden files and hard linked files', async () => {
  const root = path.join(home, 'documents');
  await fs.writeFile(path.join(disk, 'secret.txt'), 'secret');
  await fs.symlink(disk, path.join(root, 'link'));
  await fs.link(path.join(disk, 'secret.txt'), path.join(root, 'alias.txt'));
  for (const name of ['../agent/chat.sqlite', 'link/secret.txt', '.hidden', '/etc/hosts', 'alias.txt']) {
    expect((await call(doc(FilesRoute.Download, name))).ok).toBe(false);
    expect((await call(doc(FilesRoute.Upload, name), undefined, 'x')).ok).toBe(false);
  }
  expect((await (await call(FilesRoute.List)).json()).value).toEqual([]);
  expect(await fs.readFile(path.join(disk, 'secret.txt'), 'utf8')).toBe('secret');
});

test('recursive listing returns project-relative paths and skips hidden and dependency trees', async () => {
  const root = path.join(home, 'documents');
  await call(doc(FilesRoute.Upload, 'reports/work/summary.md'), second, 'ok');
  await call(doc(FilesRoute.Upload, 'node_modules/dep.txt'), second, 'skip');
  await fs.writeFile(path.join(root, '.hidden'), 'skip');
  await fs.symlink(disk, path.join(root, 'link'));
  const { value } = await (await call(FilesRoute.List + '?recursive=1')).json();
  expect(value.map((entry: { filePath: string }) => entry.filePath)).toEqual(['reports', 'reports/work', 'reports/work/summary.md']);
});

test('shared Office files have shared locks and versions, with independent agent handles', async () => {
  const name = 'reports/plan.xlsx';
  expect((await call(doc(OfficeRoute.Create, name), second, '')).ok).toBe(true);
  const file = await call(doc(FilesRoute.Download, name));
  expect(file.headers.get('content-type')).toContain('spreadsheetml');
  const opened = await (await call(doc(OfficeRoute.Open, name), second, '')).json();
  const first = await (await call(doc(OfficeRoute.Open, name), undefined, '')).json();
  const { sessionId, version } = opened.value;
  const read = OfficeRoute.Read + '?sessionId=' + sessionId;
  expect((await call(read, undefined, '')).status).toBe(403);
  expect((await call(OfficeRoute.Release + '?sessionId=' + sessionId, undefined, '')).status).toBe(403);
  expect((await call(doc(FilesRoute.Write, name), second, 'invalid')).status).toBe(403);
  const save = OfficeRoute.Save + '?revision=1&baseVersion=' + version + '&sessionId=';
  expect((await call(save + sessionId, second, Buffer.from(await makeSheetFixture()))).ok).toBe(true);
  expect((await call(save + first.value.sessionId, undefined, Buffer.from(await file.arrayBuffer()))).status).toBe(409);
  expect((await call(OfficeRoute.Release + '?sessionId=' + first.value.sessionId, undefined, '')).ok).toBe(true);
  expect((await call(doc(FilesRoute.Delete, name), undefined, '')).status).toBe(423);
  expect((await select(disk)).ok).toBe(true);
  expect((await call(read, second, '')).status).toBe(403);
  const original = path.join(home, 'documents');
  expect((await call(read, second, '', 'POST', original)).ok).toBe(true);
  expect((await call(OfficeRoute.Release + '?sessionId=' + sessionId, second, '', 'POST', original)).ok).toBe(true);
  expect((await call(doc(FilesRoute.Delete, name), undefined, '')).ok).toBe(true);
});

test('folder chooser navigates, creates only direct children, and respects mount boundaries', async () => {
  await api.close();
  api = createWorkspaces(home, undefined, disk);
  const browse = (value: object) => call(DIRECTORY_ROUTE, second, JSON.stringify(value));
  const result = await (await browse({ path: disk, action: DirectoryAction.Create, name: 'Research' })).json();
  expect(result).toEqual({ path: path.join(disk, 'Research'), parent: disk, children: [] });
  const parent = await (await browse({ path: disk, action: DirectoryAction.Browse })).json();
  expect(parent).toEqual({ path: disk, children: [result.path] });
  expect((await browse({ path: disk, action: DirectoryAction.Create, name: '../outside' })).ok).toBe(false);
  expect((await browse({ path: sandbox, action: DirectoryAction.Browse })).ok).toBe(false);
});
