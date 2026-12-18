import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import type postgres from 'postgres';

import { DshView, LocalPage, LocalSocket } from '../../../src/shared/localWeb/constants';
import { forwardHttp, forwardSocket, rejectUpgrade } from '../../../src/shared/localWeb/forward';
import { ManagedWeb as M, publicOrigin } from '../../../src/shared/localWeb/managed';
import { Media } from '../../../src/shared/localWeb/media';
import { OfficeSocketPath } from '../../../src/web/office/constants';
import { Ops, Route } from '../contract';
import { audit, type Directory } from './center';
import { loginPage } from './managedLogin';
import { sessionCookie, type singleSignOn } from './sso';
import { hash, type Tenant } from './tenants';

type Admission = (user: Tenant, requestId: string) => Promise<string>;
type Account = { owner: string; label: string; admin: boolean };
type Connection = { id: string; generation: Promise<string>; count: number };
const Method = { Get: 'GET', Post: 'POST', Head: 'HEAD', Delete: 'DELETE', Patch: 'PATCH' } as const;
const authPaths = new Set<string>([M.Login, M.Logout, M.Register, M.Session, M.Refresh]);
const sockets = new Set<string>([LocalSocket.Path, OfficeSocketPath]);
const landingPages = new Set<string>([LocalPage.ModelSetup, DshView.Page, M.Center]);
const platformPaths = new Set<string>([Media.Api, Media.Asset, Media.Admin, Route.identity, Route.users, Route.skills, Route.ops, Route.resources,
  Route.pluginHealth, Route.uiPlugins]);
function landing(value: unknown) {
  return typeof value === 'string' && landingPages.has(value) ? value : '/';
}

async function fields(req: IncomingMessage, form: boolean): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if ((size += part.length) > 4096) throw new Error();
    chunks.push(part);
  }
  const text = Buffer.concat(chunks).toString();
  const data = form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text || '{}');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
  return data;
}

export function managedGateway(sql: postgres.Sql, options: Directory, publicUrl: string,
  sso: ReturnType<typeof singleSignOn>, endpoint: (id: string) => string, admit: Admission) {
  const origin = publicOrigin(publicUrl);
  const tenants = new Map(options.users.map(user => [user.id, user]));
  const reserved = options.reserved ?? [];
  const sessions = new Map<string, Set<Duplex | ServerResponse>>();
  const active = new Map<string, Connection>();
  const ids = [...tenants.keys()];

  async function account(key: string) {
    const [user] = await sql<Account[]>`SELECT a.owner,a.admin,a.label FROM lobster_sessions s
      JOIN lobster_accounts a USING(owner) WHERE s.digest=${key} AND s.expires>now() AND a.enabled AND a.owner IN ${sql(ids)}`;
    if (user) await sql`UPDATE lobster_accounts SET seen=now() WHERE owner=${user.owner}
      AND (seen IS NULL OR seen<now()-interval '30 seconds')`;
    return user;
  }

  function revoke(key: string) {
    for (const stream of sessions.get(key) ?? []) stream.destroy();
    sessions.delete(key);
  }

  // Coalesce simultaneous asset requests. Long-lived HTTP and WS streams pin
  // the runtime, while session revocation is observed across gateway replicas.
  async function acquire(user: Tenant) {
    const id = randomUUID();
    const entry = active.get(user.id) ?? { id, generation: admit(user, id), count: 0 };
    active.set(user.id, entry);
    entry.count++;
    const release = () => {
      if (--entry.count > 0) return;
      if (active.get(user.id) === entry) active.delete(user.id);
      void sql`DELETE FROM lobster_requests WHERE id=${entry.id}`.catch(() => {});
    };
    try { return { generation: await entry.generation, release }; }
    catch (error) { release(); throw error; }
  }

  let checking = false;
  let draining = false;
  async function check() {
    if (!sessions.size || checking) return;
    checking = true;
    const keys = [...sessions.keys()];
    try {
      const live = await sql`SELECT digest FROM lobster_sessions JOIN lobster_accounts USING(owner)
        WHERE enabled AND expires>now() AND digest IN ${sql(keys)}`;
      const valid = new Set(live.map(row => row.digest));
      for (const key of keys) if (!valid.has(key)) revoke(key);
      const leases = [...active.values()].map(item => item.id);
      if (leases.length) await sql`UPDATE lobster_requests SET expires=now()+interval '200 seconds'
        WHERE id IN ${sql(leases)} AND expires>now()`;
    } catch { keys.forEach(revoke); }
    finally { checking = false; }
  }
  const timer = setInterval(() => void check(), 5000);
  timer.unref();

  async function destination(req: IncomingMessage, target: Duplex | ServerResponse, owner: string, path: string) {
    const key = sso.session(req);
    const user = tenants.get(owner)!;
    const { generation, release } = await acquire(user);
    try {
      if ((await account(key))?.owner !== owner || target.destroyed || draining) {
        release();
        return;
      }
    } catch (error) { release(); throw error; }
    const streams = sessions.get(key) ?? new Set<Duplex | ServerResponse>();
    sessions.set(key, streams);
    streams.add(target);
    target.once('close', () => {
      release();
      streams.delete(target);
      if (!streams.size && sessions.get(key) === streams) sessions.delete(key);
    });
    return { endpoint: endpoint(owner), path, headers: {
      host: origin.host, origin: origin.origin, authorization: 'Bearer ' + user.workerToken,
      [M.Owner]: owner, [M.Generation]: generation, [M.Binding]: key,
    } };
  }

  function parse(req: IncomingMessage) {
    const path = req.url ?? '';
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || req.headers.host !== origin.host ||
        (req.headers.origin && req.headers.origin !== origin.origin)) return;
    const url = new URL(path, origin);
    if (url.origin !== origin.origin || url.pathname !== path.split('?')[0] || url.hash) return;
    return url;
  }

  async function auth(req: IncomingMessage, res: ServerResponse, url: URL) {
    const path = url.pathname;
    const form = req.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded';
    const json = (status: number, data: object = {}) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    };
    const next = landing(url.searchParams.get('next'));
    const page = (status: number, token?: string) => loginPage(req, res, !!options.oidc, !!reserved.length, next, status, token);
    const key = sso.session(req);
    if (req.method === Method.Get && path === M.Login) return page(200);
    if (req.method === Method.Get && path === M.Session) {
      const user = await account(key);
      return json(200, { authenticated: !!user, user: user ?? null });
    }
    if (req.method !== Method.Post || path === M.Session) return json(405);
    if (req.headers.origin !== origin.origin) return json(403);
    const data = await fields(req, form).catch(() => null);
    if (!data) return json(400);
    const denied = () => form ? page(401) : json(401);
    if (path === M.Register) {
      const invite = typeof data.invite === 'string' ? hash(data.invite) : '';
      const slot = options.users.find(item => reserved.includes(item.id) && item.loginHash === invite);
      if (!slot || typeof data.label !== 'string' || !data.label.trim() || data.label.length > 80) return denied();
      const token = randomBytes(32).toString('hex');
      const label = data.label.trim();
      const created = await sql.begin(async tx => {
        const rows = await tx`UPDATE lobster_accounts SET label=${label},login_hash=${hash(token)},enabled=true
          WHERE owner=${slot.id} AND label IS NULL AND NOT enabled AND login_hash IS NULL RETURNING owner`;
        if (rows.length) await audit(tx, slot.id, 'register', slot.id);
        return rows.length;
      });
      if (!created) return denied();
      return form ? page(201, token) : json(201, { token });
    }
    if (path === M.Login) {
      if (typeof data.token !== 'string' || !data.token) return denied();
      const digest = hash(data.token.trim());
      const [user] = await sql`SELECT owner FROM lobster_accounts WHERE enabled AND owner IN ${sql(ids)} AND login_hash=${digest}`;
      if (!user) return denied();
      try { if (next !== M.Center) (await acquire(tenants.get(user.owner)!)).release(); }
      catch { return form ? page(503) : json(503); }
      const session = randomBytes(32).toString('hex');
      const created = await sql.begin(async tx => {
        const rows = await tx`INSERT INTO lobster_sessions(digest,owner,expires)
          SELECT ${hash(session)},owner,now()+interval '8 hours' FROM lobster_accounts
          WHERE owner=${user.owner} AND enabled AND login_hash=${digest} FOR SHARE RETURNING owner`;
        if (!rows.length) return false;
        await tx`DELETE FROM lobster_sessions WHERE digest=${key} OR expires<=now()`;
        await audit(tx, user.owner, Ops.login, user.owner);
        return true;
      });
      if (!created) return denied();
      revoke(key);
      res.setHeader('Set-Cookie', sessionCookie(session));
      if (form) return res.writeHead(303, { location: next }).end();
      return json(200, { owner: user.owner });
    }
    const user = await account(key);
    const expected = req.headers[M.Account] ?? data.account;
    if (expected && user && expected !== user.owner) return json(403);
    if (path === M.Logout) {
      await sso.logout(req, res);
      revoke(key);
      if (form) return res.writeHead(303, { location: M.Login }).end();
      return json(200);
    }
    if (!user) return json(401);
    const rows = await sql`UPDATE lobster_sessions SET expires=now()+interval '8 hours'
      WHERE digest=${key} AND expires>now() RETURNING owner`;
    if (!rows.length) return json(401);
    res.setHeader('Set-Cookie', sessionCookie(sso.sessionKey(req)));
    return json(200, { user });
  }

  function platformRoute(req: IncomingMessage) {
    const url = parse(req);
    return !!url && platformPaths.has(url.pathname) && !req.headers.authorization &&
      (req.method === Method.Get || (req.method === Method.Post && req.headers.origin === origin.origin &&
        req.headers['x-lobster'] === '1' && !!req.headers[M.Account]));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = parse(req);
    if (!url) return res.writeHead(403).end();
    const path = url.pathname;
    if (authPaths.has(path)) return auth(req, res, url);
    if (options.oidc && req.method === Method.Get && (path === Route.login || path === Route.callback)) {
      if (!await sso.redirect(req, res, path).catch(() => false)) res.writeHead(403).end();
      return;
    }
    if (path.startsWith('/internal/') || path.startsWith('/auth/')) return res.writeHead(404).end();
    const user = await account(sso.session(req));
    const read = req.method === Method.Get || req.method === Method.Head;
    if (!user) {
      if (read && !path.startsWith('/api/') && !path.startsWith('/v1/')) {
        const next = landing(req.url);
        return res.writeHead(303, { location: M.Login + (next === '/' ? '' : '?next=' + encodeURIComponent(next)) }).end();
      }
      return res.writeHead(401).end();
    }
    if (platformPaths.has(path)) return res.writeHead(403).end();
    if (path === M.Center || path === M.Script || path === M.Style) {
      if (req.method !== Method.Get) return res.writeHead(405).end();
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
      if (path === M.Center) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LobsterAI</title><link rel="icon" href="data:,"><link rel="stylesheet" href="${M.Style}"></head>
<body><div id="root" data-owner="${user.owner}" data-admin="${user.admin}"></div>
<script type="module" src="${M.Script}"></script></body></html>`);
        return;
      }
      const script = path === M.Script;
      const asset = await readFile(new URL(script ? './center.js' : './center.css', import.meta.url));
      return res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/css' }).end(asset);
    }
    if (req.headers[M.Account] && req.headers[M.Account] !== user.owner) return res.writeHead(403).end();
    if (!read && req.headers.origin !== origin.origin) return res.writeHead(403).end();
    if (!read && req.method !== Method.Post && req.method !== Method.Patch && req.method !== Method.Delete) {
      return res.writeHead(405).end();
    }
    const dest = await destination(req, res, user.owner, url.pathname + url.search);
    if (dest) forwardHttp(req, res, dest, M.Dsh);
    else if (!res.destroyed) res.writeHead(401).end();
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => socket.destroy());
    try {
      const url = parse(req);
      if (!url || req.method !== Method.Get || req.headers.upgrade?.toLowerCase() !== 'websocket') return rejectUpgrade(socket, 400);
      const user = await account(sso.session(req));
      if (!user) return rejectUpgrade(socket, 401);
      const claimed = url.searchParams.get('account');
      if (req.headers.origin !== origin.origin || (claimed && claimed !== user.owner)) return rejectUpgrade(socket, 403);
      const native = sockets.has(url.pathname);
      if (!native && !url.pathname.startsWith(M.Dsh)) return rejectUpgrade(socket, 404);
      if (native && req.headers['sec-websocket-protocol'] !== LocalSocket.Protocol) return rejectUpgrade(socket, 400);
      const dest = await destination(req, socket, user.owner, url.pathname + (native ? '' : url.search));
      if (!dest) return rejectUpgrade(socket, 401);
      forwardSocket(req, socket, head, dest);
    } catch { rejectUpgrade(socket, 503); }
  }

  function close() {
    draining = true;
    clearInterval(timer);
    for (const key of sessions.keys()) revoke(key);
  }
  return { handle, upgrade, close, platformRoute };
}
