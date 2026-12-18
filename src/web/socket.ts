import type { IncomingHttpHeaders, Server } from 'node:http';

import { WebSocket, WebSocketServer } from 'ws';

import { LocalSocket } from '../shared/localWeb/constants';
import { ManagedWeb as M } from '../shared/localWeb/managed';
import { AgentError, AgentEvent, AgentRoute } from './agent/constants';
import { Loopback } from './http';
import type { ManagedWorker } from './managed';
import { OfficeSocketPath } from './office/constants';
import type { OnlineEditors } from './office/online';
import { agentEvents } from './stream';

type Dispatch = (agentId: string, request: Request) => Promise<Response>;

export function validSocket(headers: IncomingHttpHeaders, port?: number) {
  const host = headers.host;
  return (host === Loopback + ':' + port || host === 'localhost:' + port)
    && headers.origin === 'http://' + host
    && headers['sec-websocket-protocol'] === LocalSocket.Protocol;
}

// One client-initiated turn per connection. Never route arbitrary browser-supplied RPC names or URLs.
export function attachAgentSocket(server: Server, dispatch: Dispatch, editors?: OnlineEditors, managed?: ManagedWorker) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (managed) {
      if (managed.authorize(req) !== 200 || req.headers.origin !== managed.origin.origin) return socket.destroy();
      if (req.url?.startsWith(M.Dsh)) return managed.relay.upgrade(req, socket, head);
    }
    const office = req.url === OfficeSocketPath && editors;
    const valid = managed ? req.headers['sec-websocket-protocol'] === LocalSocket.Protocol : validSocket(req.headers, req.socket.localPort);
    if ((!office && req.url !== LocalSocket.Path) || !valid) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, peer => {
      if (office) return office.attach(peer);
      const controller = new AbortController();
      const timer = setTimeout(() => peer.terminate(), 10_000);
      const stop = () => { clearTimeout(timer); controller.abort(); };
      peer.on('error', stop);
      peer.on('close', stop);
      peer.once('message', async raw => {
        clearTimeout(timer);
        // A slow tab can fall behind when multiple large tool results arrive
        // together. Wait for each write instead of abandoning the whole turn.
        const send = (value: string) => new Promise<boolean>(resolve => {
          if (peer.readyState !== WebSocket.OPEN) return resolve(false);
          peer.send(value, error => resolve(!error));
        });
        try {
          const { agentId, input } = JSON.parse(raw.toString());
          if (typeof agentId !== 'string' || !input || typeof input !== 'object') throw new Error();
          const response = await dispatch(agentId, new Request((managed?.origin.origin ?? 'http://' + req.headers.host) + AgentRoute.Chat, {
            method: 'POST', body: JSON.stringify(input), signal: controller.signal,
          }));
          if (!response.ok || !response.body) {
            const data = await response.json().catch((): null => null);
            await send(JSON.stringify({ type: AgentEvent.Error, error: data?.error ?? AgentError.InvalidInput }));
            return;
          }
          for await (const event of agentEvents(response.body)) {
            if (controller.signal.aborted || !await send(JSON.stringify(event))) break;
          }
        } catch {
          if (!controller.signal.aborted) {
            await send(JSON.stringify({ type: AgentEvent.Error, error: AgentError.Network })).catch(stop);
          }
        } finally {
          peer.close();
        }
      });
    });
  });
  return () => {
    sockets.clients.forEach(peer => peer.terminate());
    sockets.close();
  };
}
