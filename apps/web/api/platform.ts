import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import postgres from 'postgres';

import { type Metrics, Ops, Route } from '../contract';
import { notifier } from './alerts';
import { audit, center, type Directory, installed, migrate } from './center';
import type { Scale } from './kubernetes';
import { operations, provision } from './operations';
import { singleSignOn } from './sso';
import { hash, service, type Tenant } from './tenants';

type Options = Directory & {
  database: string;
  scale?: Scale;
  idleMs: number;
  address?: (id: string) => string;
};
type RuntimeState = { sleeping: boolean; generation: string | null; paused: boolean; selected: string | null };
type Row = RuntimeState & { last_active: string; next_due: string | null };
type Report = { model?: string; defaultModel?: string; paused?: boolean; metrics?: Metrics; skills?: string; owner: string; generation: string; busy: boolean; due: number | null };

export async function platform(options: Options) {
  if (!options.database || !Number.isSafeInteger(options.idleMs) || options.idleMs < 60000) {
    throw new Error('Invalid platform configuration');
  }
  const sql = postgres(options.database, { max: 12, connect_timeout: 5, onnotice: () => {} });
  const sso = singleSignOn(sql, options.oidc);
  const directory = center(sql, options);
  const notify = notifier(sql, options.webhook);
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
    await provision(tx);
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

  async function ready(tx: postgres.TransactionSql, user: Tenant, row: RuntimeState) {
    const report = await boot(user, row);
    const skills = await installed(tx, user.id);
    const body = JSON.stringify(skills);
    const selected = row.selected || report.defaultModel;
    if ((report.skills !== hash(body) && (skills.length || report.skills !== undefined)) ||
      report.model !== selected || !!report.paused !== row.paused) {
      const response = await fetch(endpoint(user.id) + Route.control, {
        method: 'PUT', headers: { ...headers(user, report.generation), 'x-paused': row.paused ? '1' : '0',
          ...(selected && { 'x-model-id': encodeURIComponent(selected) }) }, body,
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Skill synchronization failed');
    }
    return report.generation;
  }

  async function boot(user: Tenant, row: RuntimeState) {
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
  async function admit(user: Tenant, lease: string) {
    return sql.begin(async tx => {
      const [row] = await tx<Row[]>`SELECT * FROM lobster_runtimes WHERE owner=${user.id} FOR UPDATE`;
      const generation = await ready(tx, user, row);
      await tx`UPDATE lobster_runtimes SET last_active=${Date.now()}, sleeping=false,
        generation=${generation} WHERE owner=${user.id}`;
      await tx`INSERT INTO lobster_requests VALUES(${lease},${user.id},now()+interval '200 seconds')`;
      return generation;
    });
  }

  async function tick(user: Tenant) {
    return sql.begin(async tx => {
      const [row] = await tx<Row[]>`SELECT * FROM lobster_runtimes WHERE owner=${user.id}
        AND (NOT sleeping OR NOT paused AND next_due<=${Date.now() + 30000}) AND checked<=${Date.now() - 1000}
        FOR UPDATE SKIP LOCKED`;
      if (!row) return;
      await tx`DELETE FROM lobster_requests WHERE owner=${user.id} AND expires<=now()`;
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
        (row.paused || report.due === null || report.due > now + 60000) &&
        !(await tx`SELECT 1 FROM lobster_requests WHERE owner=${user.id} LIMIT 1`).length;
      if (sleep) await options.scale!(user.id, 0);
      await tx`UPDATE lobster_runtimes SET generation=${generation}, sleeping=${sleep},
        metrics=${report.metrics ? tx.json(report.metrics) : null},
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
      if (path === Route.signIn && req.method === 'POST' && req.headers.authorization) {
        await audit(sql, account.owner, Ops.login, account.owner);
        return reply(200);
      }
      if (path === Route.ops) {
        if (!account.admin) return reply(403);
        return await operations(sql, options, !!options.scale, req,
          tx => directory.verifyAdmin(tx, req, sso.session(req), account.owner), account.owner,
          async (target, row, action) => {
            if (action === Ops.wake) {
              row.generation = await boot(target, row).then(report => report.generation);
              return true;
            }
            const state = await control(target);
            if (state.busy !== false || state.generation !== row.generation ||
              (!row.paused && state.due !== null && state.due <= Date.now() + 60000)) return false;
            row.next_due = state.due === null ? null : String(state.due);
            if (action === Ops.sleep) await options.scale!(target.id, 0);
            else {
              const result = await fetch(endpoint(target.id) + Route.restart, { method: 'POST',
                headers: headers(target, state.generation), signal: AbortSignal.timeout(5000), redirect: 'error' });
              await result.body?.cancel();
              return result.ok;
            }
            return true;
          }, reply);
      }
      if (path === Route.identity) return reply(200, { ...account, issuer: options.oidc?.issuer });
      if (path === Route.users || path === Route.skills) return await directory.handle(path, req, account, sso.session(req), reply);
      if (!/^\/(api|v1)\//.test(path) || !['GET','POST','DELETE'].includes(req.method ?? '')) return reply(404);
      const lease = randomUUID();
      const generation = await admit(user, lease);
      const release = () => {
        void sql`DELETE FROM lobster_requests WHERE id=${lease}`.catch(() => {});
      };
      if (res.destroyed) return release();
      res.once('close', release);
      if (!(await directory.identify(req, sso.session(req)))) return reply(401);
      const key = req.headers['idempotency-key'];
      const length = req.headers['content-length'];
      const upstream = request(endpoint(user.id), {
        path, method: req.method, signal: AbortSignal.timeout(185000),
        headers: { ...headers(user, generation), 'content-type': 'application/json',
          ...(length ? { 'content-length': length } : req.headers['transfer-encoding'] && { 'transfer-encoding': 'chunked' }),
          ...(typeof key === 'string' && { 'idempotency-key': key }) },
      }, response => {
        const revision = response.headers['x-office-version'];
        if (revision) res.setHeader('x-office-version', revision);
        const runId = response.headers['x-run-id'];
        if (runId) res.setHeader('x-run-id', runId);
        res.setHeader('x-lobster-owner', user.id);
        if (response.headers['content-disposition'] === 'attachment') res.setHeader('content-disposition', 'attachment');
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

  return { server, tick, notify, close: () => sql.end({ timeout: 10 }) };
}
