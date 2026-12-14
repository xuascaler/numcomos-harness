import { COWORK_TEMP_SESSION_ID_PREFIX } from '@shared/cowork/constants';
import { OfficeFileError } from '@shared/office/core/officeFile';
import { OFFICE_EDITORS, SHEET_EDITOR, WORD_EDITOR } from '@shared/office/editors';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RENDERER_OFFICE_FORMATS } from '@/services/office/officeFormats';

import { OfficeRoute } from '../../../web/office/constants';
import { bindAgent, setDefaultDirectory } from '../api';
import { captureOfficeTarget, createOfficeBridge, executeOfficeRequest, saveOfficeFile } from './bridge';

const fetchMock = vi.fn<typeof fetch>();
const ok = (value: unknown) => Response.json({ success: true, value });
const sessionId = 'opaque-token';

beforeEach(() => {
  setDefaultDirectory('/documents/main');
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('window', { setInterval: vi.fn(), addEventListener: vi.fn() });
  Object.assign(window, { electron: { artifact: { office: createOfficeBridge() } } });
});

afterEach(() => {
  bindAgent(() => 'main');
  setDefaultDirectory('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browser Office bridge', () => {
  test('does not download before a pending HTTP open settles', async () => {
    let finishOpen!: (response: Response) => void;
    const promise = new Promise<Response>(resolve => { finishOpen = resolve; });
    const filePath = 'opening.docx';
    fetchMock.mockReturnValueOnce(promise);
    const opened = window.electron.artifact.office.word.open(filePath);
    const closed = vi.fn();
    const close = saveOfficeFile(filePath).then(closed);
    await new Promise(done => setTimeout(done, 0));
    expect(closed).not.toHaveBeenCalled();
    finishOpen(Response.json({ success: false, code: OfficeFileError.Unsupported }, { status: 400 }));
    await Promise.all([opened, close]);
    expect(closed).toHaveBeenCalledWith(true);
  });

  test.each(OFFICE_EDITORS)('opens $editorName files with recovery bytes and releases the server handle', async editor => {
    const filePath = '文档 & #2+' + editor.extension;
    const bridge = window.electron.artifact.office[editor.id];
    fetchMock.mockResolvedValueOnce(ok({
      filePath, sessionId, version: 'v1', readOnly: [], bytes: 'AP8B',
      recovery: { baseVersion: 'v1', revision: 2, bytes: 'AQID' },
    }));
    const opened = await bridge.open(filePath);
    expect(opened).toMatchObject({ success: true, value: {
      filePath, sessionId, bytes: Uint8Array.of(0, 255, 1), recovery: { revision: 2, bytes: Uint8Array.of(1, 2, 3) },
    } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(OfficeRoute.Open + '?' + new URLSearchParams({ filePath }));
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('X-Lobster-Web')).toBe('1');
    fetchMock.mockResolvedValueOnce(ok({ filePath, version: 'v2', bytes: '/wA=' }));
    expect(await bridge.read(sessionId)).toMatchObject({ success: true, value: { bytes: Uint8Array.of(255, 0), version: 'v2' } });
    fetchMock.mockResolvedValueOnce(ok(null));
    await bridge.release(sessionId);
    expect(fetchMock).toHaveBeenLastCalledWith(OfficeRoute.Release + '?sessionId=' + sessionId, expect.objectContaining({ keepalive: true }));
  });

  test('only posts the requested byte slice, and passes conflicts back to the original document model', async () => {
    const bridge = window.electron.artifact.office.word;
    const request = { sessionId, baseVersion: 'v2', revision: 3, bytes: Uint8Array.of(253, 0, 1, 255, 252).subarray(1, 4) };
    const conflict = { success: false, code: OfficeFileError.Conflict };
    fetchMock.mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(Response.json(conflict, { status: 409 }));
    expect(await bridge.checkpoint(request)).toEqual({ success: true, value: null });
    expect(await bridge.save(request)).toEqual(conflict);
    for (const [i, route] of [OfficeRoute.Checkpoint, OfficeRoute.Save].entries()) {
      const [url, init] = fetchMock.mock.calls[i];
      expect(url).toBe(route + '?sessionId=' + sessionId + '&baseVersion=v2&revision=3');
      expect(init?.body).toEqual(Uint8Array.of(0, 1, 255));
    }
  });

  test('rejects a mismatched format and converts unknown errors to an I/O error', async () => {
    const bridge = window.electron.artifact.office.word;
    expect(await bridge.open('wrong.xlsx')).toEqual({ success: false, code: OfficeFileError.Unsupported });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({ success: false, code: 'transport' }, { status: 502 }));
    expect(await bridge.read(sessionId)).toEqual({ success: false, code: OfficeFileError.Io });
  });

  test('binds the approved tool to the selected file and rejects cross-format requests', async () => {
    const format = RENDERER_OFFICE_FORMATS.find(item => item.spec.id === WORD_EDITOR.id)!;
    const selected = '/documents/main/selected.docx';
    const handle = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ path: selected, revision: 2 }) }] });
    vi.spyOn(format, 'loadAgent').mockResolvedValue(handle);
    const request = { requestId: 'req', tool: WORD_EDITOR.agent.tools[0].name, args: { path: 'unrelated.docx' } };
    fetchMock.mockResolvedValueOnce(ok({ filePath: selected, sessionId, version: '1', bytes: '', readOnly: [] }));
    await window.electron.artifact.office.word.open(selected);
    vi.stubGlobal('document', { querySelectorAll: () => [{
      dataset: { webOfficePath: selected }, querySelector: () => ({ getClientRects: () => [{}] }),
    }] });
    const current = { id: COWORK_TEMP_SESSION_ID_PREFIX + '1', cwd: '/documents/main' };
    bindAgent(() => 'main', () => current);
    const target = captureOfficeTarget('main', current.cwd);
    expect(target?.relative).toBe('selected.docx');
    current.id = 'chat-1';
    const answer = await executeOfficeRequest(target, current.id, selected, request);
    expect(JSON.parse(answer.content[0].text)).toEqual({ path: 'selected.docx', revision: 2 });
    expect(handle).toHaveBeenCalledWith({ ...request, args: { path: selected } });
    const denied = await executeOfficeRequest(target, current.id, selected, { ...request, tool: SHEET_EDITOR.agent.tools[0].name });
    expect(denied.isError).toBe(true);
    expect(captureOfficeTarget('other', current.cwd, current.id)).toBeUndefined();
    expect(captureOfficeTarget('main', current.cwd, 'chat-2')).toBeUndefined();
    expect((await executeOfficeRequest(target, current.id, 'another.docx', request)).isError).toBe(true);
    expect(handle).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(ok(null));
    await window.electron.artifact.office.word.release(sessionId);
  });

  test('does not redirect an approved edit to another conversation or a namesake in another cwd', async () => {
    const format = RENDERER_OFFICE_FORMATS.find(item => item.spec.id === WORD_EDITOR.id)!;
    const handle = vi.fn().mockResolvedValue({ content: [] });
    const load = vi.spyOn(format, 'loadAgent').mockResolvedValue(handle);
    const agentId = 'main';
    const chat = { agentId, id: 'chat-1', cwd: '/work/first' };
    bindAgent(() => agentId, () => chat);
    const relative = 'report.docx';
    const request = { requestId: 'approve', tool: WORD_EDITOR.agent.guidance!.editTool, args: { path: relative } };
    const path = () => chat.cwd + '/' + relative;
    vi.stubGlobal('document', { querySelectorAll: () => [{
      dataset: { webOfficePath: path() }, querySelector: () => ({ getClientRects: () => [{}] }),
    }] });
    const bridge = window.electron.artifact.office.word;
    const open = async (id: string) => {
      fetchMock.mockResolvedValueOnce(ok({ filePath: path(), sessionId: id, version: '1', bytes: '', readOnly: [] }));
      await bridge.open(path());
    };
    await open('first');
    const target = captureOfficeTarget(agentId, chat.cwd, chat.id);
    expect(target?.filePath).toBe(path());
    const edit = () => executeOfficeRequest(target, 'chat-1', relative, request);
    chat.id = 'chat-2';
    expect((await edit()).isError).toBe(true);
    chat.cwd = '/work/second';
    await open('second');
    expect((await edit()).isError).toBe(true);
    chat.id = 'chat-1';
    expect((await edit()).isError).toBe(true);
    expect(load).not.toHaveBeenCalled();
    chat.cwd = '/work/first';
    const pending = edit();
    expect(load).toHaveBeenCalledTimes(1);
    chat.id = 'chat-2';
    expect((await pending).isError).toBe(true);
    expect(handle).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(ok(null));
    await bridge.release('first');
    await bridge.release('second');
  });
});
