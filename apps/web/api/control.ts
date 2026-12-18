import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

import postgres from 'postgres';

import { publicOrigin } from '../../../src/shared/localWeb/managed';
import { Route, ServiceRole } from '../contract';
import { migratePlatform } from './cutover';
import { modelEndpoints, patchSettings, scaleDeployment } from './kubernetes';
import { mediaSettings } from './media/catalog';
import { bucketSettings } from './media/storage';
import { thresholds } from './monitoring';
import { platform } from './platform';
import { vaultKey } from './providers';
import { owners } from './tenants';

const env = process.env;
const limits = thresholds(env);
const ids = (value?: string) => value?.split(',').map(id => id.trim()).filter(Boolean) ?? [];
const users = owners(env.PLATFORM_USERS ?? '[]');
const managedOrigin = env.LOBSTER_WEB_MANAGED === '1' ? publicOrigin(env.PUBLIC_ORIGIN ?? '').origin : undefined;
async function connect() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await platform({
        managedOrigin,
        media: managedOrigin ? { ...mediaSettings(env), bucket: bucketSettings(env) } : undefined,
        users, metricsToken: env.METRICS_TOKEN, thresholds: limits, admins: ids(env.PLATFORM_ADMINS), reserved: ids(env.RESERVED_RUNTIMES),
        oidc: env.OIDC_ISSUER || env.OIDC_CLIENT_ID || env.OIDC_CLIENT_SECRET ? {
          issuer: env.OIDC_ISSUER ?? '', origin: env.PUBLIC_ORIGIN ?? '',
          client: env.OIDC_CLIENT_ID ?? '', secret: env.OIDC_CLIENT_SECRET ?? '',
        } : undefined,
        database: env.DATABASE_URL ?? '', idleMs: Number(env.IDLE_SECONDS ?? 1800) * 1000,
        warmMs: Number(env.WARM_SECONDS ?? 0) * 1000,
        maxConcurrentStarts: Number(env.MAX_CONCURRENT_STARTS ?? 4), webhook: env.ALERT_WEBHOOK_URL,
        settings: env.KUBERNETES_SERVICE_HOST && env.K8S_ADMIN_SETTINGS === 'true'
          ? { vault: vaultKey(env.PROVIDER_VAULT_KEY), endpoints: modelEndpoints(env.ADMIN_MODEL_ENDPOINTS ?? ''), patch: patchSettings } : undefined,
        scale: env.KUBERNETES_SERVICE_HOST ? scaleDeployment : undefined,
      });
    } catch {
      if (attempt >= 10) throw new Error('Platform initialization failed, check PostgreSQL and configuration');
      console.warn('[Platform] Waiting for database initialization');
      await wait(2000);
    }
  }
}
if (process.argv.includes('--migrate-platform')) {
  if (!managedOrigin || !env.DATABASE_URL) throw new Error('Managed mode and explicit database required');
  const sql = postgres(env.DATABASE_URL, { max: 1 });
  try {
    console.log('[Platform] Migrated runtimes', await migratePlatform(sql, users.map(user => user.id)));
  } finally { await sql.end(); }
  process.exit(0);
}
const control = await connect();
const scheduler = process.argv.includes('--scheduler');
const role = scheduler ? ServiceRole.scheduler : ServiceRole.control;
let lastSuccess = 0;
let writing = false;
async function pulse() {
  if (writing) return;
  writing = true;
  try {
    await control.pulse(role);
    lastSuccess = Date.now();
  } catch {
    console.error('[Platform] Service heartbeat failed');
  } finally { writing = false; }
}
await pulse();
const instances = setInterval(pulse, 10000);
const capacity = Number(env.SCHEDULER_CONCURRENCY ?? 16);
if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256) throw new Error('Invalid SCHEDULER_CONCURRENCY');
let running = 0;
let heartbeat = Date.now();
let polling = false;
let next = 0;
async function poll() {
  if (polling || running >= capacity || Date.now() < next) return;
  polling = true;
  const available = capacity - running;
  try {
    const claimed = await control.dispatch(available, work => {
      running++;
      void work.catch(() => console.error('[Scheduler] Runtime check failed')).finally(() => { running--; });
    });
    next = Date.now() + (claimed === available ? 0 : 1000);
  } catch {
    console.error('[Scheduler] Batch claim failed');
    next = Date.now() + 2000;
  } finally { polling = false; }
}
const server = scheduler ? createServer((req, res) => {
  const alive = Date.now() - heartbeat < 30000;
  const ready = alive && Date.now() - lastSuccess < 30000;
  res.writeHead((req.url === Route.live && alive) || (req.url === Route.ready && ready) ? 200 : 503);
  res.end();
}) : control.server;
let monitoring = false;
const reports = scheduler && env.ALERT_WEBHOOK_URL ? setInterval(() => {
  if (monitoring) return;
  monitoring = true;
  void control.report().catch(() => console.error('[Alerts] Could not evaluate operations'))
    .finally(() => { monitoring = false; });
}, 30000) : undefined;
let sending = false;
const alerts = scheduler && env.ALERT_WEBHOOK_URL ? setInterval(() => {
  if (sending) return;
  sending = true;
  void control.notify(users.map(user => user.id)).catch(() => console.error('[Alerts] Could not evaluate alerts'))
    .finally(() => { sending = false; });
}, 30000) : undefined;
const timer = scheduler ? setInterval(() => { heartbeat = Date.now(); void poll(); }, 250) : undefined;
const pendingMedia = new Set<Promise<void>>();
const mediaTimer = scheduler && managedOrigin ? setInterval(() => {
  if (pendingMedia.size >= 2) return;
  const run = control.mediaTick().catch(() => console.error('[Media] Scheduler unavailable'))
    .finally(() => pendingMedia.delete(run));
  pendingMedia.add(run);
}, 1000) : undefined;
server.listen(8080, '0.0.0.0');
process.once('SIGTERM', () => {
  clearInterval(instances);
  clearInterval(alerts);
  clearInterval(reports);
  clearInterval(timer);
  clearInterval(mediaTimer);
  control.drain();
  server.close(() => { void Promise.allSettled([...pendingMedia]).then(() => control.close()); });
});
