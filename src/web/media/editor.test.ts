import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCanvas } from '@napi-rs/canvas';
import { expect, test, vi } from 'vitest';

import { ImageEditingIpc, ImageEditOperation } from '../../shared/imageEditing/types';
import { WebImageAction } from '../../shared/localWeb/imageEditing';
import { SessionStore } from '../agent/store';
import { editImage } from './editor';
import { MediaApi } from './request';

test('the desktop editor reads local files, persists versions and applies a staged image edit', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'web-image-editor-')));
  const sessionId = 'fixture';
  const store = new SessionStore(dir, { agentId: 'main', dataDir: dir });
  const endpoint = { baseUrl: 'https://image.invalid/v1', model: 'art', apiKey: 'fixture-key' };
  const canvas = createCanvas(32, 32);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'red';
  ctx.fillRect(0, 0, 32, 32);
  const dataUrl = canvas.toDataURL('image/png');
  const network = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(endpoint.baseUrl + MediaApi.Edit);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + endpoint.apiKey);
    expect((init.body as FormData).get('image')).toBeInstanceOf(File);
    return Response.json({ data: [{ b64_json: dataUrl.split(',')[1] }] });
  });
  vi.stubGlobal('fetch', network);
  try {
    store.db.exec('CREATE TABLE cowork_sessions(id TEXT PRIMARY KEY, agent_id TEXT, title TEXT, updated_at INTEGER)');
    store.create(sessionId, 'Test', dir);
    const run = async (action: string, input: object) => (await editImage(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ action, input: { sessionId, ...input } }),
    }), store, endpoint)).json();
    const filePath = join(dir, 'source.png');
    writeFileSync(filePath, canvas.toBuffer('image/png'));
    symlinkSync(filePath, join(dir, 'symlink.png'));
    expect((await run(ImageEditingIpc.Open, { filePath: '../bad.png' })).success).toBe(false);
    expect((await run(ImageEditingIpc.Open, { filePath: 'symlink.png' })).success).toBe(false);
    const opened = await run(ImageEditingIpc.Open, { filePath, title: 'first' });
    expect(opened.success).toBe(true);
    const { id: sourceId } = opened.data.version;
    const saved = await run(ImageEditingIpc.Save, { sourceId, dataUrl, operation: ImageEditOperation.Markup });
    expect(saved.success).toBe(true);
    expect(readFileSync(saved.data.filePath).length).toBeGreaterThan(10);
    const stage = await run(ImageEditingIpc.Stage, { sourceId, operation: ImageEditOperation.Reframe, aspectRatio: '3:4' });
    expect(stage.success).toBe(true);
    const edited = await run(WebImageAction.Submit, { requestId: stage.data.id });
    expect(edited.success).toBe(true);
    expect(edited.data.requestId).toBe(stage.data.id);
    expect((await run(ImageEditingIpc.List, { rootId: sourceId })).data).toHaveLength(3);
    expect((await run(ImageEditingIpc.Read, { versionId: edited.data.id })).data.dataUrl).toBe(dataUrl);
    expect((await run(ImageEditingIpc.ReadSnapshot, { requestId: stage.data.id })).data.image.bytes).toBe(dataUrl.split(',')[1]);
    expect(network).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
