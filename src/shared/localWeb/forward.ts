import { type IncomingMessage, request, type ServerResponse, STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';

const requestHeaders = ['accept', 'content-type', 'content-length', 'range', 'if-none-match', 'if-modified-since',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'x-lobster-web', 'x-lobster-agent',
  'x-lobster-directory', 'x-lobster-all-tasks', 'idempotency-key'];
const responseHeaders = ['content-type', 'content-length', 'content-encoding', 'content-disposition',
  'content-range', 'accept-ranges', 'etag', 'x-file-version', 'x-office-version', 'content-security-policy',
  'x-content-type-options', 'cross-origin-resource-policy', 'referrer-policy'];
const handshake = ['sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version', 'sec-websocket-extensions'];

type Destination = { endpoint: string; path: string; headers: Record<string, string> };
function select(req: IncomingMessage, keys: string[]) {
  const headers: Record<string, string> = {};
  for (const key of keys) {
    const value = req.headers[key];
    if (typeof value === 'string') headers[key] = value;
  }
  return headers;
}

// Construct both hops from explicit fields. Client authorization, cookies, forwarding
// headers and the worker's internal credentials never travel to the next origin.
export function forwardHttp(req: IncomingMessage, res: ServerResponse, dest: Destination, redirect?: string) {
  const upstream = request(dest.endpoint, {
    path: dest.path, method: req.method, headers: { ...select(req, requestHeaders), ...dest.headers },
  }, reply => {
    const headers = select(reply, responseHeaders);
    if (redirect && reply.headers.location === redirect) headers.location = redirect;
    res.writeHead(reply.statusCode ?? 502, { ...headers, 'cache-control': 'no-store' });
    reply.on('error', () => res.destroy());
    reply.pipe(res);
  });
  upstream.setTimeout(330000, () => upstream.destroy());
  upstream.once('error', () => {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) res.writeHead(502).end();
  });
  res.once('close', () => upstream.destroy());
  req.pipe(upstream);
}

export function rejectUpgrade(socket: Duplex, status: number) {
  socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export function forwardSocket(req: IncomingMessage, socket: Duplex, head: Buffer, dest: Destination) {
  const upstream = request(dest.endpoint, { path: dest.path, method: 'GET',
    headers: { ...select(req, handshake), ...dest.headers, connection: 'Upgrade', upgrade: 'websocket' } });
  const timer = setTimeout(() => upstream.destroy(), 15000);
  socket.once('close', () => { clearTimeout(timer); upstream.destroy(); });
  socket.on('error', () => socket.destroy());
  upstream.on('error', () => { if (!socket.destroyed) rejectUpgrade(socket, 502); });
  upstream.once('response', response => {
    response.resume();
    rejectUpgrade(socket, response.statusCode ?? 502);
  });
  upstream.once('upgrade', (reply, peer, pending) => {
    clearTimeout(timer);
    if (socket.destroyed || reply.statusCode !== 101 || !reply.headers['sec-websocket-accept']) {
      peer.destroy();
      return socket.destroy();
    }
    const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
    for (const [key, value] of Object.entries(select(reply, [...handshake, 'sec-websocket-accept']))) {
      lines.push(key + ': ' + value);
    }
    peer.on('error', () => socket.destroy());
    peer.once('close', () => socket.destroy());
    socket.once('close', () => peer.destroy());
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (pending.length) socket.write(pending);
    if (head.length) peer.write(head);
    peer.pipe(socket);
    socket.pipe(peer);
  });
  upstream.end();
}
