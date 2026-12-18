import { COWORK_TEMP_SESSION_ID_PREFIX } from '@shared/cowork/constants';
import { OfficeEditorId } from '@shared/office/core/officeEditor';
import {
  type OfficeAgentRequest, type OfficeAgentToolResult, type OfficeFileBridge, OfficeFileError, type OfficePackageInfo,
} from '@shared/office/core/officeFile';
import { type OfficeBridges, officeEditorForPath } from '@shared/office/editors';
import type { SheetPackageInfo } from '@shared/office/sheet/sheetFile';
import type { SlidesPackageInfo } from '@shared/office/slides/slidesFile';
import type { WordPackageInfo } from '@shared/office/word/wordFile';

import { OfficeSaveState } from '@/services/office/core/officeDocument';
import { officeFormatForPath } from '@/services/office/officeFormats';

import { OFFICE_HEARTBEAT_MS } from '../../../web/office/constants';
import { agentCwd, getAgentId, getCurrentSession } from '../api';
import { enterprise } from '../enterpriseHost';
import { relativePath, virtualPath } from '../files';
import { managedOwner } from '../managed';
import { connectOfficeEditors } from './online';
import { officeHttp } from './transport';

const sessions = new Map<string, string>();
const opening = new Map<string, Promise<unknown>>();
const releasing = new Map<string, Promise<void>>();
const closing = new Map<string, Promise<void>>();
const unsafe = new Set<OfficeEditorId>();
const writing = new Set<string>();
let changes: BroadcastChannel | undefined;
let registerEditors: (() => void) | undefined;

/** The desktop registry disposes synchronously. The web app also waits for HTTP release before deleting. */
function release(sessionId: string): Promise<void> {
  const pending = releasing.get(sessionId);
  if (pending) return pending;
  const path = sessions.get(sessionId);
  sessions.delete(sessionId);
  registerEditors?.();
  const done = officeHttp.release(sessionId).then(() => {
    releasing.delete(sessionId);
    if (path && closing.get(path) === done) closing.delete(path);
  });
  if (path) closing.set(path, done);
  releasing.set(sessionId, done);
  return done;
}

export function waitForOfficeRelease(filePath: string) {
  return closing.get(filePath);
}

function fileBridge<T extends OfficePackageInfo>(id: OfficeEditorId): OfficeFileBridge<T> {
  return {
    async open(filePath) {
      if (officeEditorForPath(filePath)?.id !== id) return { success: false, code: OfficeFileError.Unsupported };
      const pending = officeHttp.open<T>(filePath);
      opening.set(filePath, pending);
      try {
        const result = await pending;
        if (result.success) {
          sessions.set(result.value.sessionId, filePath);
          registerEditors?.();
        }
        return result;
      } finally {
        opening.delete(filePath);
      }
    },
    read: officeHttp.read<T>,
    checkpoint: officeHttp.checkpoint,
    async save(request) {
      const { sessionId } = request;
      writing.add(sessionId);
      try {
        const result = await officeHttp.save(request);
        if (result.success) changes?.postMessage(sessions.get(sessionId));
        return result;
      } finally {
        writing.delete(sessionId);
      }
    },
    release,
    discardDraft: officeHttp.discardDraft,
    setHasUnsafeEdits(hasEdits) {
      if (hasEdits) unsafe.add(id);
      else unsafe.delete(id);
    },
    onChanged(listener) {
      const onChange = (event: MessageEvent<string>) => {
        for (const [sessionId, path] of sessions) {
          if (path === event.data && officeEditorForPath(path)?.id === id) listener(sessionId);
        }
      };
      changes?.addEventListener('message', onChange);
      return () => changes?.removeEventListener('message', onChange);
    },
    // The browser dispatches via either the interactive turn or the dedicated editor socket.
    onAgentRequest: () => () => undefined,
    respondAgent: () => undefined,
  };
}

export function createOfficeBridge(): OfficeBridges {
  const office: OfficeBridges = {
    [OfficeEditorId.Word]: {
      ...fileBridge<WordPackageInfo>(OfficeEditorId.Word),
      // Browser clients use the editor's metric-compatible bundled fonts.
      resolveFonts: async () => ({ success: true, value: { faces: [] } }),
      readFont: async () => ({ success: false, code: OfficeFileError.Forbidden }),
    },
    [OfficeEditorId.Sheet]: fileBridge<SheetPackageInfo>(OfficeEditorId.Sheet),
    [OfficeEditorId.Slides]: fileBridge<SlidesPackageInfo>(OfficeEditorId.Slides),
  };
  if (typeof BroadcastChannel !== 'undefined') changes = new BroadcastChannel(
    enterprise || managedOwner ? 'lobster-office-files:' + (enterprise?.scope ?? managedOwner) : 'lobster-office-files');
  if (enterprise) return office;
  if (typeof window.WebSocket === 'function') registerEditors ??= connectOfficeEditors(sessions);
  window.setInterval(() => {
    for (const id of sessions.keys()) void officeHttp.keepAlive(id);
  }, OFFICE_HEARTBEAT_MS);
  window.addEventListener('pagehide', event => {
    // Retain handles in the back/forward cache and never overtake a final checkpoint or save.
    if (event.persisted || unsafe.size) return;
    for (const id of sessions.keys()) if (!writing.has(id)) void release(id);
  });
  return office;
}

async function liveDocument(filePath: string) {
  // A download can be requested before the editor has finished opening.
  await opening.get(filePath);
  if (![...sessions.values()].includes(filePath)) return undefined;
  switch (officeEditorForPath(filePath)?.id) {
    case OfficeEditorId.Word: {
      const { acquireWordEditor } = await import('@/services/office/word/wordEditorSession');
      const result = await acquireWordEditor(filePath);
      return result.success ? result.value.document : undefined;
    }
    case OfficeEditorId.Sheet: {
      const { acquireSheetEditor } = await import('@/services/office/sheet/sheetEditorSession');
      const result = await acquireSheetEditor(filePath);
      if (!result.success) return undefined;
      const session = result.value;
      if (session.isCellEditing() && !await session.workbook?.endEditingAsync(true)) {
        throw new Error('Could not commit active Excel cell');
      }
      return session.document;
    }
    case OfficeEditorId.Slides: {
      const { acquireSlidesEditor } = await import('@/services/office/slides/slidesEditorSession');
      const result = await acquireSlidesEditor(filePath);
      return result.success ? result.value.document : undefined;
    }
  }
}

/** A successful checkpoint alone is not enough to download or close a modified file. */
export async function saveOfficeFile(filePath: string): Promise<boolean> {
  const doc = await liveDocument(filePath);
  if (!doc) return true;
  await doc.flush();
  const state = doc.getSnapshot();
  return !doc.dirty && !state.needsResolution && state.status !== OfficeSaveState.Error;
}

interface OfficeTarget {
  agentId: string;
  cwd: string;
  relative: string;
  filePath: string;
  handleId: string;
}

/** A new conversation has a temporary Redux ID until the socket delivers its session ID. */
export function captureOfficeTarget(agentId: string, cwd: string, sessionId?: string): OfficeTarget | undefined {
  const current = getCurrentSession();
  if (agentId !== getAgentId() || (current?.agentId && current.agentId !== agentId) || cwd !== agentCwd(agentId)) return;
  if (sessionId ? current?.id !== sessionId : current?.id && !current.id.startsWith(COWORK_TEMP_SESSION_ID_PREFIX)) return;
  for (const element of document.querySelectorAll<HTMLElement>('[data-web-office-path]')) {
    const file = element.dataset.webOfficePath;
    const editor = element.querySelector('.lobster-office-editor');
    if (!file || !editor?.getClientRects().length) continue;
    const handle = [...sessions].find(([, path]) => path === file);
    if (!handle) continue;
    try {
      const relative = relativePath(file, agentId);
      return { agentId, cwd, relative, filePath: virtualPath(relative, agentId, cwd), handleId: handle[0] };
    } catch { /* Another agent's inactive panel. */ }
  }
}

function targetStillOpen(target: OfficeTarget, sessionId: string): boolean {
  if (!sessionId) return false;
  const current = captureOfficeTarget(target.agentId, target.cwd, sessionId);
  return current?.handleId === target.handleId && current.filePath === target.filePath;
}

/** Bind to the document captured at submission, even if another conversation opens a namesake. */
export async function executeOfficeRequest(
  target: OfficeTarget | undefined, sessionId: string, requestedPath: string, request: OfficeAgentRequest,
): Promise<OfficeAgentToolResult> {
  if (!target || (requestedPath !== target.relative && requestedPath !== target.filePath) || !targetStillOpen(target, sessionId)) {
    return { isError: true, content: [{ type: 'text', text: 'The selected document is no longer open.' }] };
  }
  const { filePath } = target;
  const format = officeFormatForPath(filePath);
  if (!format || !format.spec.agent.tools.some(tool => tool.name === request.tool)) {
    return { isError: true, content: [{ type: 'text', text: 'This tool cannot operate on the selected file.' }] };
  }
  const handle = await format.loadAgent();
  if (!targetStillOpen(target, sessionId)) {
    return { isError: true, content: [{ type: 'text', text: 'The selected document is no longer open.' }] };
  }
  const result = await handle({ ...request, args: { ...request.args, path: filePath } });
  // The model's tool schema uses the relative name. Only the editor needs the
  // virtual prefix to distinguish a file with the same name in another agent.
  if (!result.isError && request.tool === format.spec.agent.guidance?.readTool && result.content[0]) {
    const payload = JSON.parse(result.content[0].text);
    if (payload.path === filePath) result.content[0].text = JSON.stringify({ ...payload, path: target.relative });
  }
  return result;
}
