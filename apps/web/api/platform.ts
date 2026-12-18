import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import postgres from 'postgres';

import { ManagedWeb } from '../../../src/shared/localWeb/managed';
import { Media } from '../../../src/shared/localWeb/media';
import { type Metrics, Observe, Ops, Route } from '../contract';
import { notifier } from './alerts';
import { modelReceipt, provisionBudgets, resources } from './budgets';
import { audit, center, type Directory, installed, migrate } from './center';
import { claimBatch, provisionDispatch } from './dispatch';
import type { Scale } from './kubernetes';
import { managedGateway } from './managedGateway';
import { catalog, type MediaOptions, provisionMedia } from './media/catalog';
import { tick as runMedia } from './media/queue';
import { mediaRequest } from './media/service';
import { monitorAlerts,provisionMonitor } from './monitorAlerts';
import { sampler, type Thresholds,thresholds } from './monitoring';
import { observation, observe } from './observations';
import { operations, provision } from './operations';
import { pluginHealth, provisionPluginHealth } from './pluginHealth';
import { exporter } from './prometheus';
import { type Authorize, coordinator, hasRequests, type Lease, Purpose } from './runtimeLease';
import { instanceHealth, provisionHealth } from './serviceHealth';
import { singleSignOn } from './sso';
import { hash, service, type Tenant } from './tenants';
import { provisionPlugins, sharedPlugins } from './uiPlugins';

type Options = Directory & {
  managedOrigin?: string;
  media?: MediaOptions;
  metricsToken?: string;
  thresholds?: Thresholds;
  database: string;
  scale?: Scale;
  idleMs: number;
  maxConcurrentStarts?: number;
  warmMs?: number;
  address?: (id: string) => string;
};
type Report = { model?: string; defaultModel?: string; paused?: boolean; metrics?: Metrics; skills?: string; owner: string; generation: string; busy: boolean; due: number | null };

export async function platform(options: Options) {
  const limit = options.maxConcurrentStarts ?? 4;
  const warmMs = options.warmMs ?? 0;
  if (!Number.isSafeInteger(warmMs) || warmMs < 0 || warmMs > 86400000) throw new Error('Invalid warm duration');
  if (!Number.isSafeInteger(limit) || limit <= 0 || !options.database || !Number.isSafeInteger(options.idleMs) || options.idleMs < 60000) {
    throw new Error('Invalid platform configuration');
  }
  const metrics = exporter(options.metricsToken, options.users);
  const limits = options.thresholds ?? thresholds();
  const sql = postgres(options.database, { max: 12, connect_timeout: 5, onnotice: () => {} });
  const sso = singleSignOn(sql, options.oidc);
  const directory = center(sql, options, !!options.managedOrigin);
  const owners = options.users.map(user => user.id);
  const media = options.media ?? { endpoints: [], downloads: [] };
  const mediaTick = async () => { if (options.managedOrigin) await runMedia(sql, media, owners); };
  const byId = new Map(options.users.map(user => [user.id, user]));
  const notify = notifier(sql, options.webhook);
  const monitor = sampler(sql, owners, limits);
  const report = monitorAlerts(sql, owners, limits, options.webhook);
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(185320617)`;
    await tx`CREATE TABLE IF NOT EXISTS lobster_runtimes(
      owner text PRIMARY KEY, generation text, sleeping boolean NOT NULL DEFAULT false,
      last_active bigint NOT NULL, next_due bigint, checked bigint NOT NULL DEFAULT 0
    )`;
    // Existing enterprise workers use a different SQLite schema and control protocol.
    await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS managed_web boolean NOT NULL DEFAULT false`;
    const [conflict] = await tx`SELECT owner FROM lobster_runtimes WHERE owner IN ${tx(owners)}
      AND managed_web<>${!!options.managedOrigin} LIMIT 1`;
    if (conflict) throw new Error('Use separate accounts and storage for managed Local Web');
    for (const user of options.users) {
      await tx`INSERT INTO lobster_runtimes(owner,last_active,sleeping,managed_web)
        VALUES(${user.id},${Date.now()},${!!options.managedOrigin},${!!options.managedOrigin})
        ON CONFLICT(owner) DO NOTHING`;
    }
    await migrate(tx, options);
    await provision(tx);
    await provisionDispatch(tx);
    await provisionBudgets(tx);
    if (options.managedOrigin) await provisionMedia(tx);
    await provisionPlugins(tx);
    await provisionPluginHealth(tx);
    await provisionHealth(tx);
    await provisionMonitor(tx);
  }).catch(async error => {
    await sql.end({ timeout: 1 });
    throw error;
  });

  const endpoint = options.address ?? (id => 'http://' + service(id) + ':' + (options.managedOrigin ? ManagedWeb.Port : 8080));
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

  const leases = coordinator(sql, limit);
  async function ready(user: Tenant, lease: Lease) {
    const { row } = lease;
    const report = await boot(user, lease);
    if (options.managedOrigin) return report.generation;
    const skills = await leases.guarded(lease, tx => installed(tx, user.id));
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

  async function boot(user: Tenant, lease: Lease) {
    const { row } = lease;
    if (!options.scale) return control(user);
    if (!row.sleeping && !row.waking) {
      try { return await control(user); } catch { /* Restore missing replica below. */ }
    }
    await leases.reserveStart(lease);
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

  async function admit(user: Tenant, requestId: string) {
    let generation = '';
    const result = await leases.perform(user.id, Purpose.request, async lease => {
      generation = await ready(user, lease);
      await leases.guarded(lease, async tx => {
        const now = Date.now();
        await tx`UPDATE lobster_runtimes SET last_active=${now},sleeping=false,waking=false,
          hits=CASE WHEN window_start<${now - 300000} THEN 1 ELSE hits+1 END,
          window_start=CASE WHEN window_start<${now - 300000} THEN ${now} ELSE window_start END,
          prewarm_at=CASE WHEN ${warmMs > 0} AND window_start>=${now - 300000} AND hits>=9 AND prewarm_at<=${now}
            THEN window_start+86100000 ELSE prewarm_at END,
          warm_until=CASE WHEN ${warmMs > 0} AND window_start>=${now - 300000} AND hits>=9
            THEN greatest(warm_until,${now + warmMs}::bigint) ELSE warm_until END,
          generation=${generation} WHERE owner=${user.id}`;
        await tx`INSERT INTO lobster_requests VALUES(${requestId},${user.id},clock_timestamp()+interval '200 seconds')`;
      });
      return 200;
    });
    if (result !== 200) throw new Error('Runtime unavailable');
    return generation;
  }

  async function tick(user: Tenant, claimed?: Lease) {
    await leases.perform(user.id, Purpose.schedule, async lease => {
      const { row } = lease;
      if (!row.enabled) {
        if (options.scale && (!row.sleeping || row.waking) && !await hasRequests(sql, user.id)) {
          await leases.guarded(lease, async () => {});
          await options.scale(user.id, 0);
          await leases.guarded(lease, async tx => {
            await tx`UPDATE lobster_runtimes SET sleeping=true,waking=false,next_due=NULL,prewarm_at=0,warm_until=0,hits=0 WHERE owner=${user.id}`;
          });
        }
        return 200;
      }
      const generation = await ready(user, lease);
      await leases.guarded(lease, async () => {});
      const report = await control(user, generation);
      if (typeof report.busy !== 'boolean' || (report.due !== null && !Number.isSafeInteger(report.due))) {
        throw new Error('Invalid runtime status');
      }
      const now = Date.now();
      const active = row.sleeping || generation !== row.generation || report.busy ? now : Number(row.last_active);
      const sleep = !!options.scale && Number(row.warm_until) <= now && now - active >= options.idleMs &&
        (row.paused || report.due === null || report.due > now + 60000) &&
        await leases.guarded(lease, async tx => {
          if (await hasRequests(tx, user.id)) return false;
          await tx`UPDATE lobster_runtimes SET operation_kind=${Purpose.sleep} WHERE owner=${user.id}`;
          return true;
        });
      if (sleep) await options.scale!(user.id, 0);
      await leases.guarded(lease, async tx => {
        await tx`UPDATE lobster_runtimes SET generation=${generation}, sleeping=${sleep},waking=false,
          metrics=${report.metrics ? tx.json(report.metrics) : null},
          last_active=${active}, next_due=${report.due}, checked=${now} WHERE owner=${user.id}`;
      });
      return 200;
    }, undefined, claimed);
  }

  async function dispatch(capacity: number, onStart: (work: Promise<void>) => void) {
    const batch = await claimBatch(sql, owners, capacity, !!options.scale, warmMs);
    for (const lease of batch) onStart(tick(byId.get(lease.row.owner)!, lease));
    return batch.length;
  }

  async function manage(target: Tenant, action: Purpose, authorize: Authorize, actor: string) {
    return leases.perform(target.id, action, async lease => {
      const { row } = lease;
      let generation = row.generation, due = row.next_due;
      if (action === Ops.wake) {
        generation = await ready(target, lease);
      } else {
        const state = await control(target);
        if (state.busy !== false || state.generation !== generation ||
          (!row.paused && state.due !== null && state.due <= Date.now() + 60000)) return 409;
        due = state.due === null ? null : String(state.due);
        if (!await leases.guarded(lease, authorize)) return 403;
        if (action === Ops.sleep) await options.scale!(target.id, 0);
        else {
          const result = await fetch(endpoint(target.id) + Route.restart, { method: 'POST',
            headers: headers(target, state.generation), signal: AbortSignal.timeout(5000), redirect: 'error' });
          await result.body?.cancel();
          if (!result.ok) return 409;
        }
      }
      return leases.guarded(lease, async tx => {
        await tx`UPDATE lobster_runtimes SET sleeping=${action === Ops.sleep},prewarm_at=0,warm_until=0,hits=0,waking=false,last_active=${Date.now()},
          next_due=${due},generation=${generation},checked=0 WHERE owner=${target.id}`;
        await audit(tx, actor, action, target.id);
        return 200;
      });
    }, authorize);
  }

  const gateway = options.managedOrigin ? managedGateway(sql, options, options.managedOrigin, sso, endpoint, admit) : undefined;
  const server = createServer(async (req, res) => {
    const path = req.url ?? '';
    res.setHeader('Cache-Control', 'no-store');
    const reply = (status: number, value: object = {}) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      if (path === Route.metrics) return await metrics(req, res, monitor);
      if (path === Route.live) return reply(200);
      if (path === Route.ready) {
        await sql`SELECT 1`;
        return reply(200);
      }
      const route = path.split('?')[0];
      if (route === Route.reservation || route === Route.settlement ||
        (gateway && (path === ManagedWeb.Policy || route === Media.Internal))) {
        const owner = req.headers['x-runtime-owner'];
        const worker = typeof owner === 'string' ? byId.get(owner) : undefined;
        if (!worker || hash(req.headers.authorization ?? '') !== hash('Bearer ' + worker.workerToken)) return reply(401);
        if (route === Media.Internal) {
          return await mediaRequest(sql, media, owners, worker.id, req, res, async tx => {
            const [row] = await tx`SELECT 1 FROM lobster_accounts WHERE owner=${worker.id} AND enabled FOR SHARE`;
            return !!row;
          }, reply);
        }
        if (route === ManagedWeb.Policy) {
          if (req.method !== 'GET') return reply(405);
          const snapshot = await sql.begin(async tx => {
            const [row] = await tx`SELECT selected,paused FROM lobster_runtimes JOIN lobster_accounts USING(owner)
              WHERE owner=${worker.id} AND enabled FOR SHARE`;
            const models = row ? await catalog(tx, media, worker.id) : [];
            return row && { ...row, owner: worker.id, skills: await installed(tx, worker.id),
              ...(models.length > 0 && { media: models }) };
          });
          return snapshot ? reply(200, snapshot) : reply(403);
        }
        return await modelReceipt(sql, req, worker.id, route === Route.reservation, reply);
      }
      if (gateway && !gateway.platformRoute(req)) {
        await gateway.handle(req, res);
        return;
      }
      if (!gateway && req.method === 'GET' && (route === Route.login || route === Route.callback)) {
        if (!await sso.redirect(req, res, route).catch(() => false)) reply(403);
        return;
      }
      if (!gateway && req.method !== 'GET' && !req.headers.authorization &&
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
      if (gateway && (route === Media.Api || route === Media.Asset || route === Media.Admin)) {
        if (route === Media.Admin && !account.admin) return reply(403);
        const authorize = route === Media.Admin ? directory.verifyAdmin : directory.verifyMember;
        return await mediaRequest(sql, media, owners, user.id, req, res,
          tx => authorize(tx, req, sso.session(req), user.id), reply);
      }
      if (path === Route.signIn && req.method === 'POST' && req.headers.authorization) {
        await audit(sql, account.owner, Ops.login, account.owner);
        return reply(200);
      }
      if (route === Route.pluginHealth) {
        return await pluginHealth(sql, req, account.owner, account.admin, !!options.webhook,
          tx => directory.verifyMember(tx, req, sso.session(req), account.owner), reply);
      }
      if (route === Route.uiPlugins) {
        return await sharedPlugins(sql, req, account.owner, account.admin, owners,
          tx => directory.verifyAdmin(tx, req, sso.session(req), account.owner), reply);
      }
      if (route === Route.resources) {
        if (!account.admin) return reply(403);
        return await resources(sql, req, owners, account.owner, tx =>
          directory.verifyAdmin(tx, req, sso.session(req), account.owner), reply);
      }
      if (path === Route.ops) {
        if (!account.admin) return reply(403);
        return await operations(sql, options, !!options.scale, req,
          tx => directory.verifyAdmin(tx, req, sso.session(req), account.owner), account.owner,
          manage, reply, monitor, !!options.metricsToken);
      }
      if (path === Route.identity) return reply(200, { ...account, issuer: options.oidc?.issuer });
      if (path === Route.users || path === Route.skills) return await directory.handle(path, req, account, sso.session(req), reply);
      if (gateway) return reply(404);
      if (!/^\/(api|v1)\//.test(path) || !['GET','POST','DELETE'].includes(req.method ?? '')) return reply(404);
      const sample = observation(req.method, path, req.headers[Observe.request]) ? await observe(sql, user.id) : null;
      if (sample && (sample.sleeping || !sample.generation)) {
        res.setHeader(Observe.sample, sample.checked);
        res.setHeader('x-lobster-owner', user.id);
        if (route === Route.agent) return reply(200, { ready: false, active: sample.metrics?.running ?? 0 });
        if (route.endsWith('/events')) return reply(200, { events: [] });
        return reply(200, []);
      }
      const lease = randomUUID();
      const generation = sample?.generation ?? await admit(user, lease);
      const renewal = sample ? undefined : setInterval(() => {
        void sql`UPDATE lobster_requests SET expires=clock_timestamp()+interval '200 seconds'
          WHERE id=${lease} AND expires>clock_timestamp()`.catch(() => {});
      }, 60000);
      const release = () => {
        if (!renewal) return;
        clearInterval(renewal);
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
        const session = response.headers['x-lobster-session'];
        if (session) res.setHeader('x-lobster-session', session);
        const offset = response.headers['x-lobster-message-offset'];
        if (offset) res.setHeader('x-lobster-message-offset', offset);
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

  if (gateway) server.on('upgrade', gateway.upgrade);
  const health = instanceHealth(sql);
  const drain = () => gateway?.close();
  return { server, tick, mediaTick, dispatch, notify, report, pulse: health.pulse, drain, close: async () => {
    drain();
    await health.leave().catch(() => {});
    await sql.end({ timeout: 10 });
  } };
}
