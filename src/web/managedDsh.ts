import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import { forwardHttp, forwardSocket, rejectUpgrade } from '../shared/localWeb/forward';
import { ManagedWeb as M } from '../shared/localWeb/managed';

// Exchange the one-shot launch URL inside the Pod. DSH credentials are never
// sent to the browser or reused across platform sessions or worker restarts.
export function dshRelay() {
  const sessions = new Map<string, { endpoint: string; cookie: string; expires: number }>();
  async function open(req: IncomingMessage, res: ServerResponse, target: string) {
    try {
      const key = req.headers[M.Binding];
      const url = new URL(target);
      if (typeof key !== 'string' || url.hostname !== '127.0.0.1' || url.protocol !== 'http:' ||
          !url.port || url.pathname !== '/' || !url.searchParams.has('token')) throw new Error();
      const reply = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      const cookie = reply.headers.getSetCookie()[0]?.split(';')[0];
      await reply.body?.cancel();
      if (reply.status !== 303 || !cookie) throw new Error();
      for (const [id, value] of sessions) if (value.expires <= Date.now()) sessions.delete(id);
      if (sessions.size >= 64 && !sessions.has(key)) return res.writeHead(429).end();
      sessions.set(key, { endpoint: url.origin, cookie, expires: Date.now() + 8 * 3600000 });
      res.writeHead(303, { location: M.Dsh }).end();
    } catch { res.writeHead(502).end(); }
  }
  function destination(req: IncomingMessage) {
    const session = sessions.get(String(req.headers[M.Binding]));
    if (!session || session.expires <= Date.now()) return;
    const path = '/' + req.url!.slice(M.Dsh.length);
    if (path.startsWith('//') || path.includes('\\') || new URL(path, session.endpoint).searchParams.has('token')) return;
    return { endpoint: session.endpoint, path, headers: { origin: session.endpoint, cookie: session.cookie } };
  }
  function forward(req: IncomingMessage, res: ServerResponse) {
    const dest = destination(req);
    if (!dest) return res.writeHead(410).end();
    forwardHttp(req, res, dest);
  }
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const dest = destination(req);
    if (!dest) return rejectUpgrade(socket, 410);
    forwardSocket(req, socket, head, dest);
  }
  return { open, forward, upgrade };
}
