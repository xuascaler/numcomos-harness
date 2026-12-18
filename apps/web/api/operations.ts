import type { IncomingMessage } from 'node:http';

import type postgres from 'postgres';

import { Catalog, type Metrics, Ops } from '../contract';
import { audit, type Directory, input, Invalid } from './center';
import { configure, isConfiguration, provisionChanges, visibleState } from './configChanges';
import type { Snapshot } from './monitoring';
import { manageProvider } from './providers';
import { type Authorize, lockRuntime, provisionLeases, type Purpose } from './runtimeLease';
import type { Tenant } from './tenants';

export async function provision(tx: postgres.TransactionSql) {
  await provisionLeases(tx);
  await provisionChanges(tx);
  await tx`CREATE TABLE IF NOT EXISTS lobster_providers(
    id text PRIMARY KEY, name text NOT NULL, endpoint text NOT NULL, models jsonb NOT NULL,
    ciphertext text NOT NULL, revision integer NOT NULL DEFAULT 1)`;
  await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS provider_id text REFERENCES lobster_providers(id),
    ADD COLUMN IF NOT EXISTS provider_revision integer,
    ADD COLUMN IF NOT EXISTS polls bigint NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS sleeping_polls bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS alert_state text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS alerted bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS alert_retry bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS endpoint text, ADD COLUMN IF NOT EXISTS cpu_limit integer,
    ADD COLUMN IF NOT EXISTS memory_limit integer,
    ADD COLUMN IF NOT EXISTS selected text, ADD COLUMN IF NOT EXISTS metrics jsonb`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_audit(
    id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL, target text NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp())`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_requests(
    id uuid PRIMARY KEY, owner text REFERENCES lobster_runtimes ON DELETE CASCADE, expires timestamptz NOT NULL)`;
  await tx`CREATE INDEX IF NOT EXISTS runtime_requests ON lobster_requests(owner,expires)`;
}

type Apply = (user: Tenant, action: Purpose, authorize: Authorize, actor: string) => Promise<number>;
export async function operations(sql: postgres.Sql, options: Directory, scalable: boolean, req: IncomingMessage,
  authorize: (tx: postgres.TransactionSql) => Promise<boolean>, actor: string, apply: Apply,
  reply: (status: number, value?: object) => void, sample: (fresh: boolean) => Promise<Snapshot>, metricsEnabled: boolean) {
  if (req.method === 'GET') {
    const ids = options.users.map(u => u.id);
    const runtimes = await sql`SELECT r.owner,enabled,label,coalesce(enabled AND seen>now()-interval '2 minutes',false) AS online,
      managed_web,sleeping,waking,polls,sleeping_polls,paused,checked,next_due,selected,provider_id,provider_revision,endpoint,cpu_limit,memory_limit,metrics,
      c.intent || jsonb_build_object('operationId',c.id,'state',${visibleState(sql)}) AS change
      FROM lobster_accounts JOIN lobster_runtimes r USING(owner) LEFT JOIN lobster_changes c ON c.id=r.change_id
      WHERE r.owner IN ${sql(ids)} ORDER BY r.owner`;
    if (runtimes.some(row => row.managed_web && row.metrics)) {
      const usage = await sql`SELECT owner,spec->>'model' AS model,sum(actual_input)::float8 AS input,
        sum(actual_output)::float8 AS output,count(*)::int AS calls,
        CASE WHEN bool_and(spec->'price'->>'input' IS NOT NULL) THEN sum(
          actual_input*(spec->'price'->>'input')::float8 + actual_output*(spec->'price'->>'output')::float8
        )/1000000 END AS usd
        FROM lobster_model_calls WHERE measured_at>=now()-interval '24 hours' AND owner IN ${sql(ids)}
        GROUP BY owner,spec->>'model'`;
      const byOwner = new Map<string, Metrics['usage']>();
      for (const { owner, model, input, output, calls, usd } of usage) {
        const items = byOwner.get(owner) ?? [];
        items.push({ model, input, output, calls, usd: usd ?? undefined });
        byOwner.set(owner, items);
      }
      for (const row of runtimes) {
        if (row.managed_web && row.metrics) row.metrics.usage = byOwner.get(row.owner) ?? [];
      }
    }
    const events = await sql`SELECT actor,action,target,at FROM lobster_audit ORDER BY id DESC LIMIT 100`;
    const providers = await sql`SELECT id,name,endpoint,models,revision FROM lobster_providers ORDER BY name,id`;
    const { dispatch,services,alerts,at,pending,limits } = await sample(true);
    return reply(200, { dispatch,services,monitor:{at,alerts,pending,limits,enabled:metricsEnabled}, providers, vault: !!options.settings?.vault, runtimes, scalable, audit: events, configurable: !!options.settings,
      endpoints: options.settings?.endpoints ?? [], webhook: !!options.webhook });
  }
  if (req.method !== 'POST') return reply(405);
  try {
    const data = await input(req);
    const { owner, action, model } = data;
    if (Object.values(Catalog).some(op => op === action)) {
      const settings = options.settings;
      if (!settings || !scalable) return reply(403);
      const result = await sql.begin(async tx => {
        if (!await authorize(tx)) return { status: 403 };
        return manageProvider(tx, settings, actor, data);
      });
      if ('runProbe' in result && result.runProbe) {
        try { return reply(200, { models: await result.runProbe() }); }
        catch { return reply(502); }
      }
      return reply(result.status);
    }
    const user = options.users.find(item => item.id === owner);
    if (!user || typeof action !== 'string') return reply(400);
    if (isConfiguration(action) || action === Ops.confirmApplied || action === Ops.confirmNotApplied) {
      if (!options.settings || !scalable) return reply(403);
      return reply(await configure(sql, options.settings, authorize, user.id, actor, action, data));
    }
    if (action === Ops.sleep || action === Ops.restart || action === Ops.wake) {
      if (!scalable) return reply(409);
      return reply(await apply(user, action, authorize, actor));
    }
    const status = await sql.begin(async tx => {
      if (!await authorize(tx)) return 403;
      const row = await lockRuntime(tx, user.id);
      if (!row.enabled || row.occupied || row.change_id) return 409;
      if (action === Ops.pause || action === Ops.resume) {
        await tx`UPDATE lobster_runtimes SET paused=${action === Ops.pause},checked=0 WHERE owner=${user.id}`;
      } else if (action === Ops.model) {
        if (typeof model !== 'string' || (model && !row.metrics?.models.includes(model))) return 400;
        await tx`UPDATE lobster_runtimes SET selected=${model || null},checked=0 WHERE owner=${user.id}`;
      } else return 400;
      await audit(tx, actor, action, user.id + (action === Ops.model ? '/' + model : ''));
      return 200;
    });
    return reply(status);
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}
