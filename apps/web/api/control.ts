import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

import { Route, ServiceRole } from '../contract';
import { modelEndpoints, patchSettings, scaleDeployment } from './kubernetes';
import { platform } from './platform';
import { vaultKey } from './providers';
import { owners } from './tenants';

const env = process.env;
const ids = (value?: string) => value?.split(',').map(id => id.trim()).filter(Boolean) ?? [];
const users = owners(env.PLATFORM_USERS ?? '[]');
async function connect() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await platform({
        users, admins: ids(env.PLATFORM_ADMINS), reserved: ids(env.RESERVED_RUNTIMES),
        oidc: env.OIDC_ISSUER || env.OIDC_CLIENT_ID || env.OIDC_CLIENT_SECRET ? {
          issuer: env.OIDC_ISSUER ?? '', origin: env.PUBLIC_ORIGIN ?? '',
          client: env.OIDC_CLIENT_ID ?? '', secret: env.OIDC_CLIENT_SECRET ?? '',
        } : undefined,
        database: env.DATABASE_URL ?? '', idleMs: Number(env.IDLE_SECONDS ?? 1800) * 1000,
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
const running = new Set<string>();
let heartbeat = Date.now();
function poll() {
  heartbeat = Date.now();
  for (const user of users) {
    if (running.has(user.id)) continue;
    running.add(user.id);
    void control.tick(user).catch(() => console.error('[Scheduler] Runtime check failed', user.id))
      .finally(() => running.delete(user.id));
  }
}
const server = scheduler ? createServer((req, res) => {
  const alive = Date.now() - heartbeat < 30000;
  const ready = alive && Date.now() - lastSuccess < 30000;
  res.writeHead((req.url === Route.live && alive) || (req.url === Route.ready && ready) ? 200 : 503);
  res.end();
}) : control.server;
let sending = false;
const alerts = scheduler && env.ALERT_WEBHOOK_URL ? setInterval(() => {
  if (sending) return;
  sending = true;
  void control.notify(users.map(user => user.id)).catch(() => console.error('[Alerts] Could not evaluate alerts'))
    .finally(() => { sending = false; });
}, 30000) : undefined;
const timer = scheduler ? setInterval(poll, 2000) : undefined;
server.listen(8080, '0.0.0.0');
process.once('SIGTERM', () => {
  clearInterval(instances);
  clearInterval(alerts);
  clearInterval(timer);
  server.close(() => { void control.close(); });
});
