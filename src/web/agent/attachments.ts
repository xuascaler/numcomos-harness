import { relative, sep } from 'node:path';

import type { CoworkStartOptions } from '../../main/libs/agentEngine/types';
import {
  buildCoworkImageAttachmentPreviews, type CoworkImageAttachmentPayload, sniffImageMimeType,
  stripDataUrlPrefix, validateCoworkImageAttachmentSize,
} from '../../shared/cowork/imageAttachments';
import { normalizeCoworkSelectedTextSnippets } from '../../shared/cowork/selectedText';
import { safeFilePath, validName } from '../workspaces/paths';
import { AgentError } from './constants';

function invalid(): never { throw new Error(AgentError.InvalidInput); }

function image(value: unknown, cwd: string): CoworkImageAttachmentPayload {
  const item = value as Partial<CoworkImageAttachmentPayload> | null;
  if (!item || typeof item.name !== 'string' || !validName(item.name)
    || typeof item.base64Data !== 'string') return invalid();
  const base64Data = stripDataUrlPrefix(item.base64Data);
  if (!validateCoworkImageAttachmentSize({ base64Data }).ok) return invalid();
  const data = Buffer.from(base64Data, 'base64');
  const mimeType = sniffImageMimeType(data);
  if (!mimeType || (item.mimeType && mimeType !== item.mimeType)) return invalid();
  const attachment: CoworkImageAttachmentPayload = { name: item.name, mimeType, base64Data, sizeBytes: data.length };
  if (typeof item.localPath === 'string' && item.localPath) {
    // Inline data is authoritative. Retain a path only for a verified workspace file.
    try { attachment.localPath = safeFilePath(cwd, relative(cwd, item.localPath).split(sep).join('/')); }
    catch { /* Clipboard images and moved originals have no durable path. */ }
  }
  if (typeof item.previewBase64Data === 'string' && item.previewBase64Data.length <= 1_000_000) {
    const preview = stripDataUrlPrefix(item.previewBase64Data);
    const type = sniffImageMimeType(Buffer.from(preview, 'base64'));
    if (type) {
      attachment.previewMimeType = type;
      attachment.previewBase64Data = preview;
    }
  }
  return attachment;
}

// Explicitly project browser fields. autoApprove, paths to retained originals,
// agent identity and all other privileged launch options stay server-owned.
export function chatContext(input: Record<string, unknown>, cwd: string, supportsImage: boolean) {
  const selected = normalizeCoworkSelectedTextSnippets(input.selectedTextSnippets);
  if (!selected.success) return invalid();
  const { systemPrompt, imageAttachments: images = [] } = input;
  if (systemPrompt !== undefined && (typeof systemPrompt !== 'string' || systemPrompt.length > 256_000)) return invalid();
  if (!Array.isArray(images) || images.length > 100 || (images.length && !supportsImage)) return invalid();
  const imageAttachments = images.length ? images.map(value => image(value, cwd)) : undefined;
  const selectedTextSnippets = selected.snippets.length ? selected.snippets : undefined;
  const options: CoworkStartOptions = {
    skipInitialUserMessage: true, imageAttachments, selectedTextSnippets,
    systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : undefined,
  };
  return {
    options,
    metadata: { imageAttachmentPreviews: buildCoworkImageAttachmentPreviews(imageAttachments), selectedTextSnippets },
  };
}
