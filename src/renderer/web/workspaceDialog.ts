import { AttachmentIntakeErrorCode, AttachmentStageResultKind } from '@shared/attachments/constants';
import type { AttachmentStageOutcome } from '@shared/attachments/types';
import { OfficeFileError } from '@shared/office/core/officeFile';

import { agentCwd, getAgentId } from './api';
import { selectDirectory } from './DirectoryDialog';
import {
  basename, directory, downloadBlob, downloadFile, errorMessage, readFile, relativePath, t, upload, virtualPath,
} from './files';
import { saveOfficeFile } from './office/bridge';

type Electron = Window['electron'];
type PickerOptions = Parameters<Electron['dialog']['selectFiles']>[0];
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

export async function statFile(filePath: string) {
  const path = relativePath(filePath);
  if (!path) return { success: true, isFile: false, isDirectory: true, size: 0, mtimeMs: 0 };
  const files = await directory(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
  const file = files.find(entry => entry.filePath === path);
  return file ? {
    success: true, isFile: !file.isDirectory, isDirectory: file.isDirectory,
    size: file.size, mtimeMs: file.modifiedAt,
  } : { success: false };
}

async function readFileAsDataUrl(filePath: string) {
  try {
    const blob = await (await readFile(filePath)).blob();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { success: true, dataUrl };
  } catch (error) { return { success: false, error: errorMessage(error) }; }
}

async function readTextFile(filePath: string, validateText?: boolean) {
  try {
    const blob = await (await readFile(filePath)).blob();
    const bytes = await blob.slice(0, MAX_TEXT_BYTES).arrayBuffer();
    const truncated = bytes.byteLength < blob.size;
    const content = new TextDecoder('utf-8', { fatal: validateText }).decode(bytes, { stream: truncated });
    return { success: true, content, size: blob.size, readBytes: bytes.byteLength, truncated, validUtf8Text: !content.includes('\0') };
  } catch (error) { return { success: false, error: errorMessage(error), validUtf8Text: false }; }
}

/** The browser supplies bytes, never a native path. Preserve the picker-time agent even if the selection changes. */
function pick(multiple: boolean, options?: PickerOptions): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    input.accept = (options?.filters ?? []).flatMap(filter => filter.extensions)
      .filter(ext => /^[a-z0-9]+$/i.test(ext)).map(ext => '.' + ext).join(',');
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

async function select(multiple: boolean, options?: PickerOptions) {
  const agent = getAgentId();
  const cwd = agentCwd(agent);
  const paths: string[] = [];
  for (const file of await pick(multiple, options)) {
    try { paths.push(await upload(file.name, file, agent, cwd)); }
    catch (error) {
      window.dispatchEvent(new CustomEvent('app:showToast', { detail: errorMessage(error) }));
    }
  }
  return agent === getAgentId() && agentCwd(agent) === cwd ? paths : [];
}

export async function saveFileCopy(filePath: string) {
  try {
    const path = virtualPath(filePath);
    if (!await saveOfficeFile(path)) return { success: false, error: t('webSaveFailed') };
    await downloadFile(path);
    return { success: true };
  } catch (error) { return { success: false, error: errorMessage(error) }; }
}

export const dialog: Electron['dialog'] = {
  selectDirectory,
  async selectFiles(options) {
    const paths = await select(true, options);
    return { success: paths.length > 0, paths };
  },
  async selectFile(options) {
    const [path] = await select(false, options);
    return { success: !!path, path: path ?? null };
  },
  async saveInlineFile({ dataBase64, fileName, mimeType, cwd }) {
    try {
      if (cwd) relativePath(cwd);
      const raw = atob(dataBase64.replace(/^data:[^,]*,/, ''));
      const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
      const path = await upload(fileName || crypto.randomUUID(), new Blob([bytes], { type: mimeType }));
      return { success: true, path };
    } catch (error) { return { success: false, path: null, error: errorMessage(error) }; }
  },
  statFile: file => statFile(file).catch(() => ({ success: false })),
  readFileAsDataUrl, readTextFile, saveFileCopy,
  generateThumbnail: async ({ filePath }) => /\.(png|jpe?g|gif|bmp|webp|avif)$/i.test(filePath)
    ? readFileAsDataUrl(filePath) : { success: false, retryable: false },
  cancelThumbnail: async () => ({ success: true, canceled: false }),
  showMessageBox: async ({ message }) => { window.alert(message); return { response: 0 }; },
};

async function stagePath(filePath: string): Promise<AttachmentStageOutcome> {
  try {
    const agent = getAgentId();
    const file = await statFile(filePath);
    if (file.success && agent === getAgentId()) return {
      success: true, resultKind: AttachmentStageResultKind.PathReference,
      name: basename(filePath), path: virtualPath(filePath, agent), byteSize: file.size, isDirectory: !!file.isDirectory,
    };
  } catch { /* Return a structured error for the composer. */ }
  return { success: false, errorCode: AttachmentIntakeErrorCode.NotFound, error: t('coworkAttachmentNotFound') };
}

async function stageBlob(fileName: string, file: Blob): Promise<AttachmentStageOutcome> {
  try {
    const agent = getAgentId();
    const path = await upload(fileName, file, agent);
    if (agent !== getAgentId()) throw new Error(OfficeFileError.Forbidden);
    return {
      success: true, resultKind: AttachmentStageResultKind.PathReference,
      path, name: basename(path), byteSize: file.size, isDirectory: false,
    };
  } catch (error) {
    const tooLarge = error instanceof Error && [OfficeFileError.TooLarge, '413'].some(code => code === error.message);
    return {
      success: false, errorCode: tooLarge ? AttachmentIntakeErrorCode.TooLarge : AttachmentIntakeErrorCode.StageFailed,
      error: errorMessage(error),
    };
  }
}

export const attachments: Electron['attachments'] = {
  stageFromPath: ({ filePath }) => stagePath(filePath),
  stageFromBytes: ({ fileName, bytes, mimeType }) => stageBlob(fileName, new Blob([new Uint8Array(bytes)], { type: mimeType })),
  async stageFromClipboard({ preferredName } = {}) {
    const agent = getAgentId();
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (!type) continue;
        const blob = await item.getType(type);
        if (agent !== getAgentId()) break;
        return stageBlob(preferredName || 'clipboard.' + type.slice(6), blob);
      }
    } catch { /* No clipboard permission. The user may choose a file instead. */ }
    return { success: false, errorCode: AttachmentIntakeErrorCode.ClipboardEmpty, error: t('coworkAttachmentReadFailed') };
  },
  // The returned references are durable workspace copies, not temporary stages.
  discardStaged: async () => ({ success: false }),
  readDurableImage: async () => ({ success: false }),
  openPermissionSettings: async () => ({ success: false }),
  async pickAccessibleFile() {
    const files = await select(true);
    return { success: true, canceled: !files.length, outcomes: await Promise.all(files.map(stagePath)) };
  },
};

async function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return { success: false };
  window.open(url, '_blank', 'noopener,noreferrer');
  return { success: true };
}

const noApps = async () => ({ success: true, apps: [] });
export const shell: Electron['shell'] = {
  openPath: saveFileCopy, showItemInFolder: saveFileCopy,
  openExternal, getAppsForFile: noApps, getBrowserApps: noApps,
  openPathWithApp: saveFileCopy, openUrlWithApp: openExternal,
  async openHtmlInBrowser(content) {
    downloadBlob(new Blob([content], { type: 'text/html' }), 'index.html');
    return { success: true };
  },
};
