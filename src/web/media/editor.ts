import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { composesImageEditLocally, ImageEditingService } from '../../main/libs/imageEditing';
import { type CoworkImageAttachmentPayload, sniffImageMimeType } from '../../shared/cowork/imageAttachments';
import {
  IMAGE_EDIT_MAX_BYTES, type ImageEditingBridge, ImageEditingIpc, type ImageEditSnapshotImages, type ImageVersion,
} from '../../shared/imageEditing/types';
import { WebImageAction } from '../../shared/localWeb/imageEditing';
import type { MediaEndpoint } from '../agent/config';
import type { SessionStore } from '../agent/store';
import { safeDirectory, safeFilePath, safeOutputPath } from '../workspaces/paths';
import { generateImage } from './image';

const methods = {
  [ImageEditingIpc.Open]: 'open', [ImageEditingIpc.Read]: 'read', [ImageEditingIpc.List]: 'list',
  [ImageEditingIpc.Save]: 'save', [ImageEditingIpc.Stage]: 'stage', [ImageEditingIpc.History]: 'history',
  [ImageEditingIpc.ReadSnapshot]: 'readSnapshot',
} as const satisfies Record<string, keyof ImageEditingBridge>;

const invalid = () => { throw new Error('Invalid image edit'); };
const relativeTo = (root: string, file: string) => relative(root, file).split(sep).join('/');

async function sessionEditor(store: SessionStore, id: string) {
  const { webImageCodec } = await import('./canvas');
  const cwd = store.row(id)?.cwd;
  if (!cwd) return invalid();
  const directory = safeDirectory(store.options.dataDir, 'image-editing', true);
  const privateRoot = safeDirectory(directory, createHash('sha256').update(id).digest('hex'), true);
  const check = () => {
    if (store.row(id)?.cwd !== cwd) invalid();
    safeDirectory(cwd);
  };
  const allowed = (file: string) => {
    const local = relativeTo(privateRoot, file);
    if (!local.startsWith('..') && !isAbsolute(local)) return safeFilePath(privateRoot, local);
    return safeFilePath(cwd, relativeTo(cwd, file));
  };
  const { db } = store;
  db.exec('CREATE TABLE IF NOT EXISTS web_image_edits(sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, data TEXT NOT NULL)');
  let changed: ImageVersion | undefined;
  const service = new ImageEditingService({
    directory, codec: webImageCodec,
    captureFile: file => { allowed(file); return { assertAllowed: () => { allowed(file); } }; },
    captureSession: () => { check(); return check; },
    getCwd: session => session === id ? cwd : undefined,
    get<T>() {
      const row = db.prepare('SELECT data FROM web_image_edits WHERE sessionId=?').get(id) as { data: string } | undefined;
      return row ? JSON.parse(row.data) as T : undefined;
    },
    set(_, data) {
      check();
      db.prepare('INSERT OR REPLACE INTO web_image_edits(sessionId,data) VALUES (?,?)').run(id, JSON.stringify(data));
    },
    getMessage: (session, message) => store.getMessage(session, message),
    changed: version => { changed = version; },
    publish: () => {},
  });
  async function submit(requestId: string, endpoint: MediaEndpoint, signal: AbortSignal) {
    const request = service.resolve(id, requestId);
    const { prompt, params } = service.generation(request, { capabilities: 'edit', parameterSpec: { images: { maxItems: 2 } } });
    const attachments: CoworkImageAttachmentPayload[] = [];
    for (const file of params.images) {
      const bytes = await readFile(allowed(file));
      const mimeType = sniffImageMimeType(bytes);
      if (!mimeType || bytes.length > IMAGE_EDIT_MAX_BYTES) return invalid();
      attachments.push({ mimeType, name: basename(file), base64Data: bytes.toString('base64') });
    }
    const { bytes, extension } = await generateImage(endpoint, { cwd, signal, attachments },
      { model: endpoint.model, prompt, size: params.size, output_format: params.output_format }, attachments.map(item => item.name));
    signal.throwIfAborted();
    check();
    const destination = composesImageEditLocally(request.operation) ? await service.downloadDirectory(request) : cwd;
    const taskId = randomUUID();
    const filename = 'image-edit-' + taskId + extension;
    const filePath = safeOutputPath(destination, filename);
    await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
    const url = pathToFileURL(filePath).href;
    await service.finalize(request, taskId, [{
      type: 'image', filePath, localPath: filePath, filename, mimeType: sniffImageMimeType(bytes)!, url, originalUrl: url,
    }]);
    return changed ?? invalid();
  }
  return { service, submit, cwd };
}

export async function editImage(request: Request, store: SessionStore, endpoint?: MediaEndpoint) {
  try {
    const { action, input } = await request.json() as {
      action: keyof typeof methods | typeof WebImageAction.Submit;
      input: { sessionId: string; requestId: string; filePath?: string };
    };
    if (typeof input?.sessionId !== 'string' || !store.row(input.sessionId)) return invalid();
    const { service, submit, cwd } = await sessionEditor(store, input.sessionId);
    if (action === WebImageAction.Submit) {
      if (!endpoint) return invalid();
      return Response.json({ success: true, data: await submit(input.requestId, endpoint, request.signal) });
    }
    if (!Object.hasOwn(methods, action)) return invalid();
    if (action === ImageEditingIpc.Open && input.filePath) {
      const file = isAbsolute(input.filePath) ? relativeTo(cwd, input.filePath) : input.filePath;
      input.filePath = safeFilePath(cwd, file);
    }
    const result = await service[methods[action]](input as never);
    const data = action === ImageEditingIpc.ReadSnapshot
      ? Object.fromEntries(Object.entries(result as ImageEditSnapshotImages).map(([key, file]) =>
        [key, { mime: file.mime, bytes: Buffer.from(file.bytes).toString('base64') }]))
      : result;
    return Response.json({ success: true, data });
  } catch {
    return Response.json({ success: false });
  }
}
