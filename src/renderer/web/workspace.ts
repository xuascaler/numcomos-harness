import { BlankDocumentKind, WorkspaceDirectoryEntryKind } from '@shared/artifactPreview/blankDocument';
import {
  type MarkdownFileBridge, MarkdownFileError, MAX_EDITABLE_MARKDOWN_BYTES,
} from '@shared/artifactPreview/markdownEditing';
import { OfficeFileError } from '@shared/office/core/officeFile';
import { OFFICE_EDITORS } from '@shared/office/editors';

import { FilesRoute } from '../../web/workspaces/constants';
import { previewHtml } from './advancedPreview';
import { agentCwd, getAgentId } from './api';
import {
  basename, directory, errorMessage, filesRequest, fileUrl, readFile, relativePath, t, upload, virtualPath,
} from './files';
import { imageEditing } from './imageEditing';
import { createOfficeBridge, waitForOfficeRelease } from './office/bridge';
import { attachments, dialog, shell, statFile } from './workspaceDialog';
import { createWorkspaceLibrary } from './workspaceLibrary';

export { captureOfficeTarget, executeOfficeRequest } from './office/bridge';

type ArtifactBridge = Window['electron']['artifact'];
const failed = (error: unknown) => ({ success: false, error: errorMessage(error) } as const);
const markdown: MarkdownFileBridge = {
  async read(filePath) {
    try {
      const response = await readFile(filePath);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > MAX_EDITABLE_MARKDOWN_BYTES) {
        return { success: false, error: t('webTooLarge'), code: MarkdownFileError.TooLarge };
      }
      const version = response.headers.get('X-File-Version');
      if (!version) throw new Error(OfficeFileError.Io);
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { success: true, file: { filePath, version, content } };
    } catch (error) { return { ...failed(error), code: MarkdownFileError.Io }; }
  },
  async save({ filePath, content, expectedVersion }) {
    try {
      if (new Blob([content]).size > MAX_EDITABLE_MARKDOWN_BYTES) {
        return { success: false, error: t('webTooLarge'), code: MarkdownFileError.TooLarge };
      }
      const url = fileUrl(FilesRoute.Write, relativePath(filePath), { baseVersion: expectedVersion });
      const { version } = await filesRequest<{ version: string }>(url, { method: 'POST', body: content });
      return { success: true, file: { filePath, version, content } };
    } catch (error) {
      const conflict = error instanceof Error && error.message === OfficeFileError.Conflict;
      return { ...failed(error), code: conflict ? MarkdownFileError.Conflict : MarkdownFileError.Io };
    }
  },
  // The original Markdown lifecycle already owns browser beforeunload protection.
  setHasUnsafeEdits() {},
};

const createBlankDocument: ArtifactBridge['createBlankDocument'] = async ({ cwd, kind, baseName }) => {
  try {
    const folder = relativePath(cwd || '');
    const suffix = kind === BlankDocumentKind.Markdown ? '.md' : OFFICE_EDITORS.find(editor => editor.id === kind)?.extension;
    if (!suffix) throw new Error(OfficeFileError.InvalidFile);
    const name = (baseName?.trim() || t('cloudSyncFileUnnamed')) + suffix;
    const filePath = await upload(folder ? folder + '/' + name : name);
    return { success: true, filePath, fileName: basename(filePath) };
  } catch (error) { return failed(error); }
};

const renameFile: ArtifactBridge['renameFile'] = async ({ filePath, newBaseName }) => {
  try {
    const agent = getAgentId();
    const cwd = agentCwd(agent);
    const file = relativePath(filePath, agent);
    const name = newBaseName.trim() + (basename(file).match(/\.[^.]+$/)?.[0] ?? '');
    // The original renderer asks the editor to close first. Its HTTP release
    // must reach the backend before rename or the file is reported as in use.
    await waitForOfficeRelease(filePath);
    const result = await filesRequest<{ filePath: string }>(
      fileUrl(FilesRoute.Rename, file, { name }), { method: 'POST' }, agent, cwd);
    return { success: true, filePath: virtualPath(result.filePath, agent, cwd), fileName: basename(result.filePath) };
  } catch (error) { return failed(error); }
};

const listWorkspaceDirectory: ArtifactBridge['listWorkspaceDirectory'] = async ({ cwd, targetPath } = {}) => {
  try {
    const agent = getAgentId();
    const rootPath = virtualPath(cwd || '', agent);
    const directoryPath = virtualPath(targetPath || rootPath, agent);
    const selected = agentCwd(agent);
    const files = await directory(directoryPath, agent);
    const entries = files.map(entry => ({
      name: entry.name, path: virtualPath(entry.filePath, agent, selected),
      kind: entry.isDirectory ? WorkspaceDirectoryEntryKind.Directory : WorkspaceDirectoryEntryKind.File,
    }));
    return { success: true, rootPath, directoryPath, entries, totalCount: entries.length, truncated: false };
  } catch (error) { return failed(error); }
};

function previewBridge() {
  const previews = new Set<string>();
  return {
    async createPreviewSession(filePath: string) {
      try {
        const agent = getAgentId();
        const cwd = agentCwd(agent);
        const file = relativePath(filePath, agent);
        const source = await (await readFile(file, agent)).text();
        const { html, interactiveHtml } = await previewHtml(source, file, async path => {
          if (agentCwd(agent) !== cwd) throw new Error(OfficeFileError.Forbidden);
          return readFile(path, agent);
        });
        const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
        previews.add(url);
        return { success: true, sessionId: url, url, interactiveHtml };
      } catch (error) { return failed(error); }
    },
    async destroyPreviewSession(id: string) {
      if (previews.delete(id)) URL.revokeObjectURL(id);
      return { success: true };
    },
  };
}

function fileWatches() {
  const watches = new Map<string, { refs: number; version?: string }>();
  const listeners = new Set<(data: { filePath: string }) => void>();
  let timer: number | undefined;
  async function poll(filePath: string) {
    const watch = watches.get(filePath);
    if (!watch || !filePath.startsWith(agentCwd() + '/')) return;
    const file = await statFile(filePath).catch(() => undefined);
    if (watches.get(filePath) !== watch || !file) return;
    const version = String(file.mtimeMs) + ':' + file.size;
    if (watch.version && watch.version !== version) listeners.forEach(listener => listener({ filePath }));
    watch.version = version;
  }
  return {
    async watchFile(path: string) {
      const watch = watches.get(path);
      if (watch) { watch.refs++; return; }
      watches.set(path, { refs: 1 });
      timer ??= window.setInterval(() => { for (const path of watches.keys()) void poll(path); }, 3000);
      await poll(path);
    },
    async unwatchFile(path: string) {
      const watch = watches.get(path);
      if (watch && --watch.refs <= 0) watches.delete(path);
      if (watches.size === 0) { window.clearInterval(timer); timer = undefined; }
    },
    onFileChanged(listener: (data: { filePath: string }) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

async function getRecentCwds(limit = 8): Promise<string[]> {
  const size = Math.min(20, Math.max(1, limit));
  const { sessions } = await window.electron.cowork.listSessions({ limit: size * 8, pinnedFirst: false });
  const paths = new Set<string>();
  for (const session of sessions ?? []) {
    const cwd = session.cwd?.trim().split(/[\\/]\.lobsterai-tasks[\\/]/)[0];
    if (cwd) paths.add(cwd);
    if (paths.size >= size) break;
  }
  return [...paths];
}

export function createWorkspaceBridge() {
  const artifact = {
    webWorkspace: true, imageEditing,
    office: createOfficeBridge(), markdown, createBlankDocument, renameFile, listWorkspaceDirectory,
    probeGitWorkspace: async request => {
      try {
        return await filesRequest<Awaited<ReturnType<ArtifactBridge['probeGitWorkspace']>>>(
          FilesRoute.Git, {}, getAgentId(), request?.cwd || agentCwd());
      } catch { return { isGitRepository: false, changedFileCount: 0, branch: null }; }
    },
    listLocalWebServices: options => filesRequest<Awaited<ReturnType<ArtifactBridge['listLocalWebServices']>>>(
      FilesRoute.Services, { method: 'POST', body: JSON.stringify(options || {}) }),
    onBrowserWindowOpen: () => () => {},
    ...previewBridge(), ...fileWatches(),
  } satisfies Partial<ArtifactBridge> & { webWorkspace: true };
  return { artifact, dialog, attachments, shell, getRecentCwds, library: createWorkspaceLibrary() };
}
