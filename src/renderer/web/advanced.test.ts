import { afterEach, expect, test, vi } from 'vitest';

import { ASK_USER_QUESTION_TOOL_NAME, COWORK_TEMP_SESSION_ID_PREFIX, CoworkIpcChannel as Action } from '../../shared/cowork/constants';
import { CoworkSideChatIpcChannel as Side } from '../../shared/cowork/sideChat';
import { AGENT_HEADER } from '../../web/workspaces/constants';
import { advancedBridge } from './advanced';
import { imageExports } from './advancedImage';
import { advancedSessions } from './advancedSessions';
import { sideBridge } from './advancedSide';

const { download } = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock('./files', () => ({ downloadBlob: download, errorMessage: (error: Error) => error.message }));
vi.mock('./agents', () => ({ listAgents: async () => [{ id: 'worker', enabled: true }, { id: 'main', enabled: true }] }));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

test('message editing waits for the persisted session before requesting state', async () => {
  const fetch = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', fetch);
  const bridge = advancedBridge(() => 'main', new Map(), async () => ({ success: false }), vi.fn(), vi.fn());
  expect(await bridge.getMessageEdit(COWORK_TEMP_SESSION_ID_PREFIX + '1')).toEqual({ success: true });
  expect(fetch).not.toHaveBeenCalled();
  expect(await bridge.getMessageEdit('real-session')).toEqual({ success: true });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('question and approval hydration share a read and restore the session owner', async () => {
  const origins = new Map<string, string>();
  const watch = vi.fn();
  const fetch = vi.fn(async (_path: string, init: RequestInit) => {
    const agent = new Headers(init.headers).get(AGENT_HEADER);
    const { action } = JSON.parse(String(init.body));
    expect(action).toBe(Action.PermissionList);
    return Response.json({ success: true, items: [{
      sessionId: 'parent-' + agent,
      approval: { id: 'approval-' + agent, tool: agent === 'worker' ? ASK_USER_QUESTION_TOOL_NAME : 'write', detail: '{}' },
    }] });
  });
  vi.stubGlobal('fetch', fetch);
  const bridge = advancedSessions(id => origins.get(id) ?? 'main', origins, async () => ({ sessions: [] }),
    (sessionId, approval) => ({ sessionId, request: {
      sessionId, requestId: approval.id, toolName: approval.tool, toolInput: {},
    } }), watch);
  const [questions, approvals] = await Promise.all([bridge.getPendingQuestions!(), bridge.listPendingPermissions!()]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(questions.map(question => question.sessionId)).toEqual(['parent-worker']);
  expect(approvals.items).toHaveLength(2);
  expect(origins.get('parent-worker')).toBe('worker');
  expect(watch).toHaveBeenCalledTimes(2);
});

test('side conversation events survive UTF-8 and NDJSON network boundaries', async () => {
  const side = sideBridge(() => 'worker', new Map());
  const message = { sideChatId: 'side', parentSessionId: 'parent', message: { content: '本地回复' } };
  const bytes = new TextEncoder().encode(JSON.stringify({ action: Side.StreamMessage, data: message }) + '\n');
  vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } }));
  const listener = vi.fn();
  const remove = side.onStreamMessage(listener);
  expect(await side.sendMessage({ parentSessionId: 'parent', sideChatId: 'side', prompt: 'hello' })).toEqual({ success: true });
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(message));
  remove();
});

test('saves the original stitched PNG bytes as a browser download', async () => {
  const result = await imageExports.saveResultImage({ pngBase64: 'iVBORw0KGgo=', defaultFileName: 'task/image.png' });
  expect(result.success).toBe(true);
  expect(download.mock.calls[0][1]).toBe('task_image.png');
  expect(Array.from(new Uint8Array(await download.mock.calls[0][0].arrayBuffer()))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
});

test('local HTML dependencies remain below the file directory', async () => {
  const { previewAssetPath } = await import('./advancedPreview');
  const file = 'reports/summary.html';
  expect(previewAssetPath(file, './assets/chart.png?v=1')).toBe('reports/assets/chart.png');
  expect(previewAssetPath(file, '主题.css')).toBe('reports/主题.css');
  for (const value of ['../secret.png', '%2e%2e/a.css', '/private.png', 'file:///doc.png', 'https://example.invalid/image.png',
    'data:text/html,test', '\\share\\a.css', '.hidden/a.png', 'script.js', 'a.svg', 'broken%.css']) {
    expect(previewAssetPath(file, value)).toBeUndefined();
  }
});
