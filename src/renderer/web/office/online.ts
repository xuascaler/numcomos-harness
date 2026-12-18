import { LocalSocket } from '@shared/localWeb/constants';
import type { OfficeAgentToolResult } from '@shared/office/core/officeFile';

import { officeFormatForPath } from '@/services/office/officeFormats';

import {
  type OfficeCommand, OfficeFrame, type OfficeReport, OfficeSocketPath, type OnlineOfficeCall,
} from '../../../web/office/constants';
import { virtualPath } from '../files';
import { socketUrl } from '../managed';
import { withOfficeLocation } from './transport';

const unavailable = (): OfficeAgentToolResult => ({
  isError: true,
  content: [{ type: 'text', text: 'The Office editor is unavailable or has been reopened. Read the document again.' }],
});

/** Resolve by the exact server-supplied document, even when another conversation currently has focus. */
export async function runOnlineOffice(
  call: OnlineOfficeCall, sessions: ReadonlyMap<string, string>, signal: AbortSignal,
): Promise<OfficeAgentToolResult> {
  const { request, handleId, agentId, cwd, relative } = call;
  const filePath = handleId ? sessions.get(handleId) : virtualPath(relative, agentId, cwd);
  if (!filePath || signal.aborted) return unavailable();
  const format = officeFormatForPath(filePath);
  if (!format?.spec.agent.tools.some(tool => tool.name === request.tool)) return unavailable();
  const edit = request.tool !== format.spec.agent.guidance?.readTool;
  if (edit && (!handleId || !Number.isSafeInteger(request.args.expectedRevision))) return unavailable();
  const handle = await format.loadAgent();
  if (signal.aborted || (handleId && sessions.get(handleId) !== filePath)) return unavailable();
  const dispatch = () => handle({ ...request, args: { ...request.args, path: filePath } });
  // Desktop's lazy agent handler acquires the live session or opens it in its offscreen registry.
  return handleId ? dispatch() : withOfficeLocation(filePath, call, dispatch);
}

/** A dedicated socket keeps scheduled work independent from the lifetime of an interactive turn. */
export function connectOfficeEditors(sessions: ReadonlyMap<string, string>) {
  let connection: WebSocket | undefined;
  let retry: number | undefined;
  let delay = 1000;
  const send = (frame: OfficeReport) => {
    if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify(frame));
  };
  const register = () => send({ type: OfficeFrame.Ready, handles: [...sessions.keys()] });
  const connect = () => {
    if (connection) return;
    const socket = connection = new WebSocket(socketUrl(OfficeSocketPath), LocalSocket.Protocol);
    const active = new Map<string, AbortController>();
    socket.onopen = () => { delay = 1000; register(); };
    socket.onmessage = async event => {
      if (connection !== socket) return;
      const frame: OfficeCommand = JSON.parse(event.data);
      if (frame.type === OfficeFrame.Cancel) {
        active.get(frame.requestId)?.abort();
        return;
      }
      if (frame.type !== OfficeFrame.Call) return;
      const { requestId } = frame.request;
      const controller = new AbortController();
      active.set(requestId, controller);
      try {
        const result = await runOnlineOffice(frame, sessions, controller.signal);
        if (controller.signal.aborted || connection !== socket) return;
        const handleId = frame.handleId ?? [...sessions].find(([, path]) =>
          path === virtualPath(frame.relative, frame.agentId, frame.cwd))?.[0];
        send({ type: OfficeFrame.Done, requestId, handleId, result });
      } catch {
        if (connection === socket) send({ type: OfficeFrame.Done, requestId, result: unavailable() });
      } finally {
        active.delete(requestId);
      }
    };
    socket.onclose = () => {
      for (const call of active.values()) call.abort();
      if (connection !== socket) return;
      connection = undefined;
      retry = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    };
  };
  window.addEventListener('pagehide', () => {
    window.clearTimeout(retry);
    connection?.close();
    connection = undefined;
  });
  window.addEventListener('pageshow', connect);
  connect();
  return register;
}
