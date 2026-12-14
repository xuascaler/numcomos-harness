import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import { WebSocket } from 'ws';

import type { OfficeAgentToolResult } from '../../shared/office/core/officeFile';
import { officeEditorForPath } from '../../shared/office/editors';
import { failure, isOfficeResult } from '../agent/turn';
import { safeFilePath } from '../workspaces/paths';
import { OfficeFrame, type OfficeReport, type OnlineOfficeCall } from './constants';

type Reply = Pick<Extract<OfficeReport, { type: typeof OfficeFrame.Done }>, 'result' | 'handleId'>;
type Pending = { peer: WebSocket; finish: (value: Reply) => void };
type ReadVersion = { handleId: string; revision: number };
export type ScheduledOffice = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<OfficeAgentToolResult>;

const offline = () => failure('The LobsterAI editor disconnected. The edit status may be unknown. Do not repeat or overwrite the file.');
const changed = () => failure('The editor changed since the last read. Read the file again before editing.');
const fileKey = (file: string) => realpathSync.native(file);
const MAX_HANDLES = 1024;

/** One local account. The HTTP file store, never the tab, establishes each handle's file identity. */
export class OnlineEditors {
  private readonly handles = new Map<string, string>();
  private readonly peers = new Map<WebSocket, Set<string>>();
  private readonly pending = new Map<string, Pending>();

  opened(handleId: string, file: string) {
    this.handles.set(handleId, fileKey(file));
  }

  release(handleId: string) {
    this.handles.delete(handleId);
    for (const handles of this.peers.values()) handles.delete(handleId);
  }

  get available() {
    return this.peers.size > 0;
  }

  attach(peer: WebSocket) {
    const timeout = setTimeout(() => peer.terminate(), 10_000);
    const disconnect = () => {
      clearTimeout(timeout);
      this.peers.delete(peer);
      for (const call of this.pending.values()) if (call.peer === peer) call.finish({ result: offline() });
    };
    peer.on('error', disconnect);
    peer.on('close', disconnect);
    peer.on('message', raw => {
      try {
        const report: OfficeReport = JSON.parse(raw.toString());
        if (report.type === OfficeFrame.Ready && Array.isArray(report.handles) && report.handles.length <= MAX_HANDLES) {
          clearTimeout(timeout);
          this.peers.set(peer, new Set(report.handles.filter(id => this.handles.has(id))));
          return;
        }
        if (report.type === OfficeFrame.Done && isOfficeResult(report.result)) {
          const call = this.pending.get(report.requestId);
          if (call?.peer === peer) call.finish(report);
          return;
        }
      } catch { /* Invalid client data must never reach DSH. */ }
      peer.terminate();
    });
  }

  private dispatch(peer: WebSocket, call: OnlineOfficeCall, timeout: number, signal: AbortSignal): Promise<Reply> {
    const { requestId } = call.request;
    const { promise, resolve: finish } = Promise.withResolvers<Reply>();
    const cancel = () => {
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ type: OfficeFrame.Cancel, requestId }));
      finish({ result: offline() });
    };
    signal.throwIfAborted();
    const timer = setTimeout(cancel, timeout);
    signal.addEventListener('abort', cancel, { once: true });
    this.pending.set(requestId, { peer, finish });
    peer.send(JSON.stringify(call), error => { if (error) finish({ result: offline() }); });
    return promise.finally(() => {
      this.pending.delete(requestId);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    });
  }

  /** Each execution owns its read versions. A reopened file may restart at the same revision number. */
  forRun(agentId: string, getCwd: () => string, validate?: (path: string) => string): ScheduledOffice | undefined {
    if (!this.available) return;
    const versions = new Map<string, ReadVersion>();
    return async (tool, args, signal) => {
      const input = args.path;
      if (typeof input !== 'string' || !input.trim()) return failure('A document path is required.');
      const editor = officeEditorForPath(input);
      if (!editor?.agent.tools.some(def => def.name === tool)) return failure('This tool cannot edit this file type.');
      let cwd: string;
      let file: string;
      let name: string;
      try {
        cwd = getCwd();
        if (validate && validate(cwd) !== cwd) return changed();
        const target = resolve(cwd, input);
        name = relative(cwd, target).split(sep).join('/');
        if (isAbsolute(input) && validate && (name.startsWith('../') || isAbsolute(name))) {
          cwd = validate(dirname(input));
          name = relative(cwd, target).split(sep).join('/');
        }
        file = fileKey(safeFilePath(cwd, name));
      } catch {
        return failure('The Office document does not exist or is unavailable in this workspace.');
      }

      let peer: WebSocket | undefined;
      let handleId: string | undefined;
      for (const [tab, handles] of this.peers) {
        if (tab.readyState !== WebSocket.OPEN) continue;
        peer ??= tab;
        for (const id of handles) {
          if (this.handles.get(id) !== file) continue;
          if (handleId) return failure('Several tabs have this file open. Close duplicate tabs before editing. Do not overwrite the file.');
          handleId = id;
          peer = tab;
        }
      }
      if (!peer) return offline();
      const read = editor.agent.guidance?.readTool;
      const bound = versions.get(file);
      const params = { ...args, path: file };
      if (tool !== read) {
        if (!bound || bound.handleId !== handleId
          || (args.expectedRevision !== undefined && args.expectedRevision !== bound.revision)) return changed();
        Object.assign(params, { expectedRevision: bound.revision });
      }
      const reply = await this.dispatch(peer, {
        type: OfficeFrame.Call, agentId, cwd, relative: name, handleId,
        request: { requestId: randomUUID(), tool, args: params },
      }, editor.agent.timeoutMs, signal);
      if (reply.result.isError) return reply.result;
      const id = reply.handleId;
      if (!id || (handleId && id !== handleId) || !this.peers.get(peer)?.has(id) || this.handles.get(id) !== file) return offline();
      try {
        const { revision } = JSON.parse(reply.result.content[0].text);
        if (Number.isSafeInteger(revision)) versions.set(file, { revision, handleId: id });
        else versions.delete(file);
      } catch {
        versions.delete(file);
      }
      return reply.result;
    };
  }
}
