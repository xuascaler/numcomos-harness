import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import postgres from 'postgres';

import { Route } from '../contract';
import { center, type Directory, installed, migrate } from './center';
import type { Scale } from './kubernetes';
import { singleSignOn } from './sso';
import { hash, service, type Tenant } from './tenants';

type Options = Directory & {
  database: string;
  scale?: Scale;
  idleMs: number;
  address?: (id: string) => string;
};
type Row = { sleeping: boolean; generation: string | null; last_active: string; next_due: string | null };
type Report = { skills?: string; owner: string; generation: string; busy: boolean; due: number | null };

export async function platform(options: Options) {
  if (!options.database || !Number.isSafeInteger(options.idleMs) || options.idleMs < 60000) {
    throw new Error('Invalid platform configuration');
  }
  const sql = postgres(options.database, { max: 12, connect_timeout: 5, onnotice: () => {} });
  const sso = singleSignOn(sql, options.oidc);
  const directory = center(sql, options);
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(185320617)`;
    await tx`CREATE TABLE IF NOT EXISTS lobster_runtimes(
      owner text PRIMARY KEY, generation text, sleeping boolean NOT NULL DEFAULT false,
      last_active bigint NOT NULL, next_due bigint, checked bigint NOT NULL DEFAULT 0
    )`;
    for (const user of options.users) {
      await tx`INSERT INTO lobster_runtimes(owner,last_active) VALUES(${user.id},${Date.now()})
        ON CONFLICT(owner) DO NOTHING`;
    }
    await migrate(tx, options);
  }).catch(async error => {
    await sql.end({ timeout: 1 });
    throw error;
  });

  const endpoint = options.address ?? (id => 'http://' + service(id) + ':8080');
  const headers = (user: Tenant, generation?: string) => ({
    authorization: 'Bearer ' + user.workerToken, 'x-runtime-owner': user.id,
    ...(generation && { 'x-runtime-generation': generation }),
  });
  async function control(user: Tenant, generation?: string): Promise<Report> {
    const response = await fetch(endpoint(user.id) + Route.control, {
      method: generation ? 'POST' : 'GET', headers: headers(user, generation),
      redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Runtime unreachable');
    }
    const report: Report = await response.json();
    if (report.owner !== user.id || !report.generation || (generation && report.generation !== generation)) {
      throw new Error('Unexpected runtime identity');
    }
    return report;
  }

  async function ready(tx: postgres.TransactionSql, user: Tenant, row: Row) {
    const report = await boot(user, row);
    const skills = await installed(tx, user.id);
    const body = JSON.stringify(skills);
    if (report.skills !== hash(body) && (skills.length || report.skills !== undefined)) {
      const response = await fetch(endpoint(user.id) + Route.control, {
        method: 'PUT', headers: headers(user, report.generation), body,
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Skill synchronization failed');
    }
    return report.generation;
  }

  async function boot(user: Tenant, row: Row) {
    if (!options.scale) return control(user);
    if (!row.sleeping) {
      try { return await control(user); } catch { /* Restore missing replica below. */ }
    }
    await options.scale(user.id, 1);
    const until = Date.now() + 120000;
    while (Date.now() < until) {
      try {
        const report = await control(user);
        if (!row.sleeping || report.generation !== row.generation) return report;
      } catch { /* Wait for readiness and Service routing. */ }
      await delay(1000);
    }
    throw new Error('Runtime startup timeout');
  }

  // One PostgreSQL row lock serializes scale changes and dispatch admission per user.
  async function admit(user: Tenant) {
    return sql.begin(async tx => {
      const [row] = await tx<Row[]>`SELECT * FROM lobster_runtimes WHERE owner=${user.id} FOR UPDATE`;
      const generation = await ready(tx, user, row);
      await tx`UPDATE lobster_runtimes SET last_active=${Date.now()}, sleeping=false,
        generation=${generation} WHERE owner=${user.id}`;
      return generation;
    });
  }

  async function tick(user: Tenant) {
    return sql.begin(async tx => {
      const [row] = await tx<Row[]>`SELECT * FROM lobster_runtimes WHERE owner=${user.id}
        AND (NOT sleeping OR next_due<=${Date.now() + 30000}) AND checked<=${Date.now() - 1000}
        FOR UPDATE SKIP LOCKED`;
      if (!row) return;
      if (!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${user.id} AND enabled`).length) {
        if (options.scale && !row.sleeping) {
          await options.scale(user.id, 0);
          await tx`UPDATE lobster_runtimes SET sleeping=true,next_due=NULL WHERE owner=${user.id}`;
        }
        return;
      }
      const generation = await ready(tx, user, row);
      if (!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${user.id} AND enabled`).length) return;
      const report = await control(user, generation);
      if (typeof report.busy !== 'boolean' || (report.due !== null && !Number.isSafeInteger(report.due))) {
        throw new Error('Invalid runtime status');
      }
      const now = Date.now();
      const active = row.sleeping || generation !== row.generation || report.busy ? now : Number(row.last_active);
      const sleep = !!options.scale && now - active >= options.idleMs &&
        (report.due === null || report.due > now + 60000);
      if (sleep) await options.scale!(user.id, 0);
      await tx`UPDATE lobster_runtimes SET generation=${generation}, sleeping=${sleep},
        last_active=${active}, next_due=${report.due}, checked=${now} WHERE owner=${user.id}`;
    });
  }

  const server = createServer(async (req, res) => {
    const path = req.url ?? '';
    res.setHeader('Cache-Control', 'no-store');
    const reply = (status: number, value: object = {}) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      if (path === Route.live) return reply(200);
      if (path === Route.ready) {
        await sql`SELECT 1`;
        return reply(200);
      }
      const route = path.split('?')[0];
      if (req.method === 'GET' && (route === Route.login || route === Route.callback)) {
        if (!await sso.redirect(req, res, route).catch(() => false)) reply(403);
        return;
      }
      if (req.method !== 'GET' && !req.headers.authorization &&
        (!options.oidc || req.headers.origin !== options.oidc.origin || req.headers['x-lobster'] !== '1')) return reply(403);
      if (path === Route.logout && req.method === 'POST') {
        await sso.logout(req, res);
        return reply(200);
      }
      const account = await directory.identify(req, sso.session(req));
      if (path === Route.auth) return reply(200, { sso: !!options.oidc, authenticated: !!account });
      const user = options.users.find(item => item.id === account?.owner);
      if (!user || !account) return reply(401);
      if (req.headers['x-lobster-account'] && req.headers['x-lobster-account'] !== user.id) return reply(401);
      if (path === Route.identity) return reply(200, { ...account, issuer: options.oidc?.issuer });
      if (path === Route.users || path === Route.skills) return await directory.handle(path, req, account, sso.session(req), reply);
      if (!/^\/(api|v1)\//.test(path) || !['GET','POST','DELETE'].includes(req.method ?? '')) return reply(404);
      const generation = await admit(user);
      if (res.destroyed) return;
      if (!(await directory.identify(req, sso.session(req)))) return reply(401);
      const key = req.headers['idempotency-key'];
      const length = req.headers['content-length'];
      const upstream = request(endpoint(user.id), {
        path, method: req.method, signal: AbortSignal.timeout(185000),
        headers: { ...headers(user, generation), 'content-type': 'application/json',
          ...(length ? { 'content-length': length } : req.headers['transfer-encoding'] && { 'transfer-encoding': 'chunked' }),
          ...(typeof key === 'string' && { 'idempotency-key': key }) },
      }, response => {
        const runId = response.headers['x-run-id'];
        if (runId) res.setHeader('x-run-id', runId);
        res.setHeader('x-lobster-owner', user.id);
        res.writeHead(response.statusCode ?? 502, {
          'content-type': response.headers['content-type'] ?? 'application/json',
        });
        response.on('error', () => res.destroy());
        response.pipe(res);
      });
      upstream.on('error', () => {
        if (res.headersSent || res.destroyed) res.destroy();
        else reply(502);
      });
      res.once('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      if (!res.headersSent && !res.destroyed) reply(503);
    }
  });

  return { server, tick, close: () => sql.end({ timeout: 10 }) };
}
