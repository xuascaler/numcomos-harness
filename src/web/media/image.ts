import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, sep } from 'node:path';

import type { HostToolProvider } from '../../main/libs/dsh/dshHostBridgeWiring';
import { createDshMediaGenerationProvider } from '../../main/libs/dsh/dshMediaGenerationTool';
import { MediaGenerationAction, MediaGenerationTool } from '../../main/mediaGenerationPolicy';
import {
  type CoworkImageAttachmentPayload, readImageDimensions, SniffableImageMimeType, sniffImageMimeType,
} from '../../shared/cowork/imageAttachments';
import { IMAGE_EDIT_MAX_BYTES, IMAGE_EDIT_MAX_PIXELS } from '../../shared/imageEditing/types';
import { MediaDeliveryStatus, MediaTaskStatus } from '../../shared/media/constants';
import type { MediaEndpoint } from '../agent/config';
import { safeFilePath, safeOutputPath, validName } from '../workspaces/paths';
import { MediaApi, requestMedia } from './request';

export const IMAGE_TOOL = MediaGenerationTool.Image;
const extensions: Record<string, string> = {
  [SniffableImageMimeType.Png]: '.png', [SniffableImageMimeType.Jpeg]: '.jpg', [SniffableImageMimeType.Webp]: '.webp',
};
type ImageTurn = {
  cwd: string; signal: AbortSignal; attachments?: CoworkImageAttachmentPayload[];
  approve: (detail: string) => Promise<boolean>;
};

function validate(bytes: Uint8Array) {
  const mime = sniffImageMimeType(bytes);
  const dimensions = readImageDimensions(bytes);
  if (!mime || !extensions[mime] || bytes.length > IMAGE_EDIT_MAX_BYTES || !dimensions
    || !dimensions.width || !dimensions.height || dimensions.width * dimensions.height > IMAGE_EDIT_MAX_PIXELS) {
    throw new Error('Invalid image');
  }
  return mime;
}

export async function loadReference(turn: Omit<ImageTurn, 'approve'>, name: string) {
  const attached = turn.attachments?.find(item => item.name === name || item.localPath === name);
  if (attached?.base64Data) return Buffer.from(attached.base64Data, 'base64');
  const ref = isAbsolute(name) ? relative(turn.cwd, name).split(sep).join('/') : name;
  const file = await open(safeFilePath(turn.cwd, ref), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > IMAGE_EDIT_MAX_BYTES) throw new Error('Invalid image');
    return await file.readFile();
  } finally { await file.close(); }
}

function saved(file: string) {
  return {
    content: [{ type: 'text', text: '![' + basename(file) + '](<' + file + '>)' }],
    details: { status: MediaTaskStatus.Succeeded, deliveryStatus: MediaDeliveryStatus.Saved, filePath: file },
  };
}

function failure(text: string) {
  return { isError: true, content: [{ type: 'text', text }] };
}

export async function generateImage(
  endpoint: MediaEndpoint, turn: Omit<ImageTurn, 'approve'>, fields: Record<string, string>, refs: string[],
) {
  const { signal } = turn;
  let payload: FormData | Record<string, string> = fields;
  if (refs.length) {
    payload = new FormData();
    for (const [key, value] of Object.entries(fields)) payload.set(key, value);
    let size = 0;
    for (const ref of refs) {
      const bytes = await loadReference(turn, ref);
      const type = validate(bytes);
      size += bytes.length;
      if (size > IMAGE_EDIT_MAX_BYTES) throw new Error('Too many reference images');
      payload.append(refs.length > 1 ? 'image[]' : 'image', new Blob([new Uint8Array(bytes)], { type }), basename(ref));
    }
  }
  const result = await requestMedia(endpoint, refs.length ? MediaApi.Edit : MediaApi.Generate, payload, signal) as {
    data?: { b64_json?: unknown }[];
  };
  const encoded = result?.data?.[0]?.b64_json;
  if (typeof encoded !== 'string') throw new Error('Missing b64_json');
  const bytes = Buffer.from(encoded, 'base64');
  const extension = extensions[validate(bytes)];
  return { bytes, extension };
}

export function imageProvider(endpoint: MediaEndpoint, turn: ImageTurn): HostToolProvider {
  const native = createDshMediaGenerationProvider(async ({ args, signal: requestSignal }) => {
    if (args.action === MediaGenerationAction.List) {
      return { content: [{ type: 'text', text: JSON.stringify([{ modelId: endpoint.model, generate: true, edit: true }]) }] };
    }
    if (args.action === MediaGenerationAction.Status) return failure('The configured provider returns a final image synchronously.');
    const signal = requestSignal ? AbortSignal.any([turn.signal, requestSignal]) : turn.signal;
    try {
      signal.throwIfAborted();
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      const op = typeof args.imageOperation === 'string' ? args.imageOperation.trim() : '';
      const refs = [...new Set([...(Array.isArray(args.images) ? args.images : []), ...(args.image ? [args.image] : [])])];
      if ((!prompt && !op) || prompt.length > 32_000 || (op && !refs.length)
        || refs.length > 8 || refs.some(ref => typeof ref !== 'string' || !ref.trim())) {
        return failure('Provide an image prompt and use local filenames or current attachments for edits.');
      }
      const detail = JSON.stringify({ provider: new URL(endpoint.baseUrl).host, model: endpoint.model, prompt, operation: op, images: refs });
      if (!await turn.approve(detail)) return failure('The image request was declined.');
      signal.throwIfAborted();
      const fields: Record<string, string> = { model: endpoint.model, prompt: [op, prompt].filter(Boolean).join(': ') };
      if (typeof args.size === 'string' && /^(?:auto|[1-9]\d{1,3}x[1-9]\d{1,3})$/.test(args.size)) fields.size = args.size;
      if (typeof args.quality === 'string' && /^(?:auto|high|medium|low|standard|hd)$/.test(args.quality)) fields.quality = args.quality;
      if (typeof args.background === 'string' && /^(?:auto|transparent|opaque)$/.test(args.background)) fields.background = args.background;
      if (/^dall-e-/i.test(endpoint.model)) fields.response_format = 'b64_json';
      const { bytes, extension } = await generateImage(endpoint, { ...turn, signal }, fields, refs);
      const preferred = typeof args.filename === 'string' ? args.filename.trim() : '';
      const stem = validName(preferred) && Buffer.byteLength(preferred) < 128
        ? basename(preferred, extname(preferred)).replace(/[\[\]()]/g, '_') : 'image';
      const file = safeOutputPath(turn.cwd, stem + '-' + randomUUID() + extension);
      signal.throwIfAborted();
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      return saved(file);
    } catch {
      return failure('Image request failed. Check the model, endpoint and workspace image files.');
    }
  });
  return {
    listDescriptors: () => native.listDescriptors().filter(tool => tool.name === IMAGE_TOOL).map(tool => ({
      ...tool, description: 'Generate or edit an image using the configured image model. Use a prompt and for edits an image filename from this workspace or current attachment. Returns a saved file link immediately. No remote reference URLs.',
    })),
    execute: native.execute,
  };
}
