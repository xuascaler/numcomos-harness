import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { DshView } from '../shared/localWeb/constants';
import { WEB_IMAGE_EDIT_ROUTE } from '../shared/localWeb/imageEditing';
import { ManagedWeb as M } from '../shared/localWeb/managed';
import { AgentRoute } from './agent/constants';
import { IM_ROUTE } from './im/constants';
import type { ManagedWorker } from './managed';
import { ALL_TASKS_HEADER } from './tasks/constants';
import { AGENT_HEADER, DIRECTORY_HEADER, DIRECTORY_ROUTE, WORKSPACES_ROUTE } from './workspaces/constants';

export const Loopback = '127.0.0.1';
export type WebHandler = ((request: Request) => Promise<Response>) & {
  consumeDshView?: (url: URL, session?: string) => string | undefined;
};
const MAX_UPLOAD = 80 * 1024 * 1024;
const MAX_COMMAND = 4 * 1024 * 1024;
const media: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.gif': 'image/gif', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf', '.ico': 'image/x-icon',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff',
};

function reject(res: ServerResponse, status: number) {
  res.writeHead(status).end();
}

export function localHandler(uiDir: string, handler: WebHandler, managed?: ManagedWorker) {
  const ui = resolve(uiDir);
  return async (req: IncomingMessage, res: ServerResponse) => {
    const port = req.socket.localPort;
    const host = req.headers.host;
    const origin = managed?.origin.origin ?? 'http://' + host;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (managed) {
      if (req.method === 'GET' && (req.url === M.Live || req.url === M.Ready)) return res.writeHead(200).end();
      const code = managed.authorize(req);
      if (code !== 200) return reject(res, code);
      if (req.url === M.Restart && req.method === 'POST') {
        if (managed.report().busy) return reject(res, 409);
        res.once('finish', () => process.kill(process.pid, 'SIGTERM'));
        return res.writeHead(200).end();
      }
      if (req.url === M.Runtime) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(managed.report()));
        return;
      }
      if (req.url?.startsWith(M.Dsh)) return managed.relay.forward(req, res);
    } else if (host !== Loopback + ':' + port && host !== 'localhost:' + port) return reject(res, 403);
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'self' blob:; media-src 'self' blob: data:; connect-src 'self' " + origin.replace(/^http/, 'ws') + "; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    if (req.headers.origin && req.headers.origin !== origin) return reject(res, 403);
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const url = new URL(req.url ?? '/', origin);
      if (url.origin !== origin) return reject(res, 403);

      if (url.pathname.startsWith(DshView.TicketPrefix)) {
        // Only a top-level navigation from our launch page may consume a ticket.
        if (req.method !== 'GET' || req.headers['sec-fetch-site'] !== 'same-origin'
          || req.headers['sec-fetch-mode'] !== 'navigate' || req.headers['sec-fetch-dest'] !== 'document') {
          return reject(res, 403);
        }
        const target = handler.consumeDshView?.(url, managed ? String(req.headers[M.Binding]) : undefined);
        if (!target) return reject(res, 410);
        if (managed) return managed.relay.open(req, res, target);
        res.writeHead(303, { Location: target }).end();
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        // Reject cross-origin forms and navigations as well as DNS rebinding.
        if (req.headers['x-lobster-web'] !== '1') return reject(res, 403);
        const files = url.pathname === WEB_IMAGE_EDIT_ROUTE || url.pathname === AgentRoute.Skills || url.pathname.startsWith('/api/files/') || url.pathname.startsWith('/api/office/');
        if (!files && url.pathname !== DIRECTORY_ROUTE && url.pathname !== WORKSPACES_ROUTE && !url.pathname.startsWith('/api/agent/')
          && url.pathname !== IM_ROUTE && !url.pathname.startsWith('/api/tasks/')) return reject(res, 404);
        const directory = req.headers[DIRECTORY_HEADER.toLowerCase()];
        const agentId = req.headers[AGENT_HEADER.toLowerCase()];
        if (agentId !== undefined && (typeof agentId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(agentId))) return reject(res, 400);
        const limit = files ? MAX_UPLOAD : MAX_COMMAND;
        if (Number(req.headers['content-length']) > limit) return reject(res, 413);
        if (['GET', 'HEAD'].includes(req.method ?? '') && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) {
          return reject(res, 400);
        }
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > limit) return reject(res, 413);
          chunks.push(chunk);
        }
        const request = new Request(url, {
          method: req.method,
          headers: {
            'content-type': req.headers['content-type'] ?? 'application/octet-stream',
            ...(managed && url.pathname === DshView.Route ? { [M.Binding]: String(req.headers[M.Binding]) } : {}),
            ...(typeof directory === 'string' ? { [DIRECTORY_HEADER]: directory } : {}),
            ...(typeof agentId === 'string' ? { [AGENT_HEADER]: agentId } : {}),
            ...(req.headers[ALL_TASKS_HEADER.toLowerCase()] === '1' ? { [ALL_TASKS_HEADER]: '1' } : {}),
          },
          body: length ? Buffer.concat(chunks) : undefined,
          signal: controller.signal,
        });
        const result = await handler(request);
        result.headers.forEach((value, key) => res.setHeader(key, value));
        res.writeHead(result.status);
        if (result.body) {
          await pipeline(Readable.fromWeb(result.body as import('node:stream/web').ReadableStream), res);
        } else res.end();
        return;
      }

      if (!['GET', 'HEAD'].includes(req.method ?? '')) return reject(res, 405);
      const pathname = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
      const file = resolve(ui, '.' + pathname);
      if (!file.startsWith(ui + sep) || pathname.includes('\0')) return reject(res, 404);
      const info = await stat(file).catch((): null => null);
      if (!info?.isFile()) return reject(res, 404);
      if (managed && pathname === '/index.html') {
        // Same-origin HTML forms need a non-opaque Origin for platform logout.
        res.setHeader('Referrer-Policy', 'same-origin');
        const html = await readFile(file, 'utf8');
        const meta = '<meta name="' + M.Meta + '" content="' + managed.owner + '">';
        res.writeHead(200, { 'content-type': media['.html'] }).end(html.replace('<head>', '<head>' + meta));
        return;
      }
      res.setHeader('Content-Type', media[extname(file)] ?? 'application/octet-stream');
      res.setHeader('Content-Length', info.size);
      if (req.method === 'HEAD') res.end();
      else await pipeline(createReadStream(file), res);
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error('[LocalWeb] Request failed', error);
      if (!res.headersSent) reject(res, 500);
      else res.destroy();
    }
  };
}
