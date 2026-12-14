import { BlankDocumentKind, WorkspaceDirectoryEntryKind } from '@shared/artifactPreview/blankDocument';
import { MarkdownFileError } from '@shared/artifactPreview/markdownEditing';
import { AttachmentIntakeSource } from '@shared/attachments/constants';
import { LibraryErrorCode } from '@shared/library/constants';
import { OfficeFileError } from '@shared/office/core/officeFile';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { validateLibraryTaskGroups, validateLibraryTaskItems } from '@/components/library/libraryTaskGridValidation';
import {
  LibraryWindowRefreshStatus, validateLibraryLocalAppend, validateLibraryLocalPage,
} from '@/components/library/libraryWindowRefresh';
import { createBlankWorkspaceDocument, listWorkspaceDirectory, renameLocalArtifactFile } from '@/services/artifactWorkspace';
import { intakeIncomingFiles, intakeNativePaths } from '@/services/attachmentIntake';

import { OfficeRoute } from '../../web/office/constants';
import { AGENT_HEADER, DIRECTORY_HEADER, FilesRoute } from '../../web/workspaces/constants';
import { agents } from './agents';
import { agentCwd, bindAgent, defaultDirectory, setAgentDirectory, setDefaultDirectory } from './api';
import { fileUrl, relativePath, virtualPath } from './files';
import { createWorkspaceBridge } from './workspace';

const fetchMock = vi.fn<typeof fetch>();
const ok = (value: unknown) => Response.json({ success: true, value });
const currentHeader = (i: number) => new Headers(fetchMock.mock.calls[i][1]?.headers).get(AGENT_HEADER);
let agent = 'main';

beforeEach(() => {
  agent = 'main';
  bindAgent(() => agent);
  setDefaultDirectory('/Users/test/project');
  setAgentDirectory('main', '/documents/main');
  vi.stubGlobal('window', { setInterval: vi.fn(), addEventListener: vi.fn() });
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('localStorage', { getItem: () => null });
  Object.assign(window, { electron: createWorkspaceBridge() });
});

afterEach(() => {
  vi.unstubAllGlobals();
  bindAgent(() => 'main');
  setDefaultDirectory('');
  setAgentDirectory('main');
});

test('absolute file paths preserve nested names and reject other roots', () => {
  expect(relativePath(agentCwd())).toBe('');
  expect(virtualPath('a/方案 & #2+.docx')).toBe('/documents/main/a/方案 & #2+.docx');
  for (const file of ['/documents/other/a', '/documents/main-copy/a', '/Users/x', '../x', '.hidden', 'file:///etc/test', 'a\\b']) {
    expect(() => relativePath(file)).toThrow(OfficeFileError.Forbidden);
  }
});

test('My Files passes the original grid and list validators across pages of equal-time uploads', async () => {
  const names = ['文档 1.docx', '文档 2.docx', '文档 3.docx', '演示.pptx', 'a'.repeat(190) + '.xlsx'];
  const files = names.map(name => ({ filePath: name, name, size: 10, isDirectory: false, modifiedAt: 120.25 }));
  fetchMock.mockImplementation(async () => ok(files));
  const library = window.electron.library;
  const groups = await library.listLocalTaskGroups();
  if (!groups.success) throw new Error(groups.error);
  const grid = validateLibraryTaskGroups(groups.data, {});
  expect(grid.groups[0].matchedFileCount).toBe(5);
  const request = { sessionId: grid.groups[0].session.sessionId, pageSize: 3 };
  const start = await library.listLocalTaskItems(request);
  if (!start.success) throw new Error(start.error);
  const first = validateLibraryTaskItems(start.data, request);
  expect(first.items).toEqual(grid.groups[0].previewItems);
  const continuation = { ...request, itemCursor: first.nextItemCursor };
  const rest = await library.listLocalTaskItems(continuation);
  if (!rest.success) throw new Error(rest.error);
  const last = validateLibraryTaskItems(rest.data, continuation);
  expect(last.items).toHaveLength(2);
  const invalid = await library.listLocalTaskItems({ ...continuation, keyword: '文档' });
  expect(invalid).toMatchObject({ success: false, code: LibraryErrorCode.InvalidCursor });
  const local = await library.listLocal({ pageSize: 3 });
  if (!local.success) throw new Error(local.error);
  expect(validateLibraryLocalPage(local.data, { pageSize: 3 }).status).toBe(LibraryWindowRefreshStatus.Success);
  const next = await library.listLocal({ pageSize: 3, cursor: local.data.nextCursor });
  if (!next.success) throw new Error(next.error);
  expect(validateLibraryLocalAppend(local.data, next.data, { pageSize: 3 }).status)
    .toBe(LibraryWindowRefreshStatus.Success);
});

test('the original composer uploads drop bytes once and uses the server-assigned name', async () => {
  const name = 'note 2.txt';
  const path = virtualPath(name);
  fetchMock.mockResolvedValueOnce(ok({ filePath: name }));
  const file = new File(['test'], 'note.txt', { type: 'text/plain' });
  const dropped = await intakeIncomingFiles({ files: [file], source: AttachmentIntakeSource.Drop });
  expect(dropped).toMatchObject({ attachments: [{ name, path, byteSize: 4 }], errors: [] });
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe(fileUrl(FilesRoute.Upload, file.name));
  expect(await (options?.body as Blob).text()).toBe('test');
  expect(currentHeader(0)).toBe(agent);
  const entry = { filePath: name, name, size: 4, isDirectory: false, modifiedAt: 10 };
  fetchMock.mockResolvedValueOnce(ok([entry]));
  const picked = await intakeNativePaths({ paths: [path] });
  expect(picked).toEqual(dropped);
  expect(fetchMock.mock.calls[1][0]).toBe(fileUrl(FilesRoute.List, ''));
  fetchMock.mockResolvedValueOnce(ok([entry]));
  const library = await window.electron.library.listLocal();
  expect(library).toMatchObject({ success: true, data: { list: [{ filePath: path, title: name }] } });
});

test('workspace APIs list, create, and rename using project-relative filenames', async () => {
  const name = '测试.docx';
  fetchMock.mockResolvedValueOnce(ok({ filePath: name }));
  const result = await createBlankWorkspaceDocument({ cwd: agentCwd(), kind: BlankDocumentKind.Word, baseName: '测试' });
  expect(result).toEqual({ success: true, filePath: virtualPath(name), fileName: name });
  expect(fetchMock.mock.calls[0][0]).toBe(fileUrl(OfficeRoute.Create, name));
  fetchMock.mockResolvedValueOnce(ok([{ filePath: name, name, isDirectory: false }]));
  expect(await listWorkspaceDirectory({ cwd: agentCwd() })).toMatchObject({
    success: true, entries: [{ path: virtualPath(name), name, kind: WorkspaceDirectoryEntryKind.File }],
  });
  fetchMock.mockResolvedValueOnce(ok({ filePath: 'renamed.docx' }));
  const renamed = await renameLocalArtifactFile(virtualPath(name), 'renamed');
  expect(renamed).toEqual({ success: true, filePath: virtualPath('renamed.docx'), fileName: 'renamed.docx' });
  expect(fetchMock.mock.calls[2][0]).toBe(fileUrl(FilesRoute.Rename, name, { name: 'renamed.docx' }));
});

test('typed Office handles keep their agent across tab switches, including save, read, and release', async () => {
  const sessionId = 'blob';
  const relative = 'subdir/report.docx';
  const filePath = virtualPath(relative);
  const bridge = window.electron.artifact.office.word;
  const file = { filePath: relative, bytes: 'Aw==', version: 'abc', sessionId };
  fetchMock.mockResolvedValueOnce(ok(file)).mockResolvedValueOnce(ok({ version: 'def' }))
    .mockResolvedValueOnce(ok(file)).mockResolvedValueOnce(ok(null));
  const opened = await bridge.open(filePath);
  expect(opened).toMatchObject({ success: true, value: { filePath } });
  expect(fetchMock.mock.calls[0][0]).toBe(fileUrl(OfficeRoute.Open, relative));
  agent = 'second';
  expect(await bridge.open(filePath)).toEqual({ success: false, code: OfficeFileError.Forbidden });
  expect(await bridge.save({ sessionId, baseVersion: 'abc', bytes: new Uint8Array([3]), revision: 4 })).toMatchObject({ success: true });
  expect(await bridge.read(sessionId)).toMatchObject({ success: true, value: { filePath } });
  await bridge.release(sessionId);
  expect([0, 1, 2, 3].map(currentHeader)).toEqual(['main', 'main', 'main', 'main']);
  for (const [, init] of fetchMock.mock.calls) {
    expect(new Headers(init?.headers).get(DIRECTORY_HEADER)).toBe(encodeURIComponent('/documents/main'));
  }
});

test('Markdown keeps the server SHA and reports stale writes to the original conflict UI', async () => {
  const filePath = virtualPath('notes.md');
  const md = window.electron.artifact.markdown;
  fetchMock.mockResolvedValueOnce(new Response('draft', { headers: { 'X-File-Version': 'abc' } }));
  expect(await md.read(filePath)).toMatchObject({ success: true, file: { content: 'draft', version: 'abc', filePath } });
  fetchMock.mockResolvedValueOnce(Response.json({ success: false, code: OfficeFileError.Conflict }, { status: 409 }));
  expect(await md.save({ filePath, expectedVersion: 'abc', content: 'next' })).toMatchObject({ success: false, code: MarkdownFileError.Conflict });
  expect(fetchMock.mock.calls[1][0]).toBe(fileUrl(FilesRoute.Write, 'notes.md', { baseVersion: 'abc' }));
});

test('session folder wins over the selected Agent folder, then the global project', async () => {
  const base = '/user/test/project';
  const selected = '/user/共享工作';
  const other = '/user/other';
  const current = { id: agent, workingDirectory: selected, configuredDirectory: selected };
  fetchMock.mockResolvedValueOnce(Response.json({
    defaultDirectory: base,
    agents: [current, { id: 'second', workingDirectory: base, configuredDirectory: '' }],
  }));
  const list = await agents.list();
  expect(defaultDirectory()).toBe(base);
  expect(list.map(item => item.workingDirectory)).toEqual([selected, '']);
  expect(agentCwd()).toBe(selected);
  expect(agentCwd('second')).toBe(base);
  bindAgent(() => agent, () => ({ agentId: 'main', cwd: other }));
  expect(agentCwd()).toBe(other);
  expect(agentCwd('second')).toBe(base);
  const bridge = window.electron.artifact.office.word;
  const sessionId = 'saved-cwd';
  fetchMock.mockResolvedValueOnce(ok({ sessionId, bytes: 'YQ==', version: 'abc' }));
  await bridge.open(other + '/memo.docx');
  fetchMock.mockResolvedValueOnce(Response.json({ agent: { ...current, workingDirectory: base, configuredDirectory: '' } }));
  await agents.update(agent, { workingDirectory: '' });
  expect(agentCwd()).toBe(other);
  bindAgent(() => agent);
  expect(agentCwd()).toBe(base);
  fetchMock.mockResolvedValueOnce(ok(null));
  await bridge.release(sessionId);
  for (const i of [1, 3]) {
    expect(new Headers(fetchMock.mock.calls[i][1]?.headers).get(DIRECTORY_HEADER)).toBe(encodeURIComponent(other));
  }
});

test('recent folder picker deduplicates task subfolders using the original ordering', async () => {
  const sessions = ['/data/.lobsterai-tasks/report', '/data', '/user/tmp', '/user/old'].map(cwd => ({ cwd }));
  const listSessions = vi.fn(async () => ({ sessions }));
  Object.assign(window.electron, { cowork: { listSessions } });
  expect(await window.electron.getRecentCwds(2)).toEqual(['/data', '/user/tmp']);
  expect(listSessions).toHaveBeenCalledWith({ limit: 16, pinnedFirst: false });
});
