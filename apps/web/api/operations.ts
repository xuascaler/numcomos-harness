import type { IncomingMessage } from 'node:http';

import type postgres from 'postgres';

import { Catalog, Ops } from '../contract';
import { audit, type Directory, input, Invalid } from './center';
import { changeFor } from './kubernetes';
import { findProvider, manageProvider, unlock } from './providers';
import type { Tenant } from './tenants';

export async function provision(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_providers(
    id text PRIMARY KEY, name text NOT NULL, endpoint text NOT NULL, models jsonb NOT NULL,
    ciphertext text NOT NULL, revision integer NOT NULL DEFAULT 1)`;
  await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS provider_id text REFERENCES lobster_providers(id),
    ADD COLUMN IF NOT EXISTS provider_revision integer,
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

type Row = { generation: string | null; sleeping: boolean; paused: boolean; selected: string | null;
  metrics: { models: string[] } | null; next_due: string | null };
type Apply = (user: Tenant, row: Row, action: string) => Promise<boolean>;
export async function operations(sql: postgres.Sql, options: Directory, scalable: boolean, req: IncomingMessage,
  authorize: (tx: postgres.TransactionSql) => Promise<boolean>, actor: string, apply: Apply,
  reply: (status: number, value?: object) => void) {
  if (req.method === 'GET') {
    const ids = options.users.map(u => u.id);
    const runtimes = await sql`SELECT owner,enabled,label,coalesce(enabled AND seen>now()-interval '2 minutes',false) AS online,
      sleeping,paused,checked,next_due,selected,provider_id,provider_revision,endpoint,cpu_limit,memory_limit,metrics FROM lobster_accounts JOIN lobster_runtimes USING(owner)
      WHERE owner IN ${sql(ids)} ORDER BY owner`;
    const events = await sql`SELECT actor,action,target,at FROM lobster_audit ORDER BY id DESC LIMIT 100`;
    const providers = await sql`SELECT id,name,endpoint,models,revision FROM lobster_providers ORDER BY name,id`;
    return reply(200, { providers, vault: !!options.settings?.vault, runtimes, scalable, audit: events, configurable: !!options.settings,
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
      return reply(result.status, 'models' in result ? { models: result.models } : {});
    }
    const user = options.users.find(item => item.id === owner);
    if (!user || typeof action !== 'string') return reply(400);
    const status = await sql.begin(async tx => {
      const [row] = await tx<Row[]>`SELECT * FROM lobster_runtimes WHERE owner=${user.id} FOR UPDATE`;
      if (!await authorize(tx)) return 403;
      if (!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${user.id} AND enabled`).length) return 409;
      if (action === Ops.assign || action === Ops.quota || action === Ops.provider || action === Ops.resetProvider) {
        if (!options.settings || !scalable) return 403;
        const { vault, endpoints } = options.settings;
        const profile = action === Ops.assign ? await findProvider(tx, data) : undefined;
        if (action === Ops.assign && !profile) return 409;
        if (profile && (!vault || !endpoints.includes(profile.endpoint))) return 403;
        const change = profile ? {
          action: Ops.provider, endpoint: profile.endpoint, models: profile.models, key: unlock(vault!, profile),
        } as const : changeFor(action, data, endpoints);
        if (!change) return 400;
        if (!row.sleeping || (await tx`SELECT 1 FROM lobster_requests WHERE owner=${user.id} AND expires>now() LIMIT 1`).length) {
          return 409;
        }
        await options.settings.patch(user.id, change);
        if (change.action === Ops.quota) {
          await tx`UPDATE lobster_runtimes SET cpu_limit=${change.cpu},memory_limit=${change.memory} WHERE owner=${user.id}`;
        } else {
          await tx`UPDATE lobster_runtimes SET provider_id=${profile?.id ?? null},
            provider_revision=${profile?.revision ?? null},selected=null,metrics=null,checked=0,
            endpoint=${change.action === Ops.provider ? change.endpoint : null}
            WHERE owner=${user.id}`;
        }
      } else if (action === Ops.pause || action === Ops.resume) {
        await tx`UPDATE lobster_runtimes SET paused=${action === Ops.pause},checked=0 WHERE owner=${user.id}`;
      } else if (action === Ops.model) {
        if (typeof model !== 'string' || (model && !row.metrics?.models.includes(model))) return 400;
        await tx`UPDATE lobster_runtimes SET selected=${model || null},checked=0 WHERE owner=${user.id}`;
      } else if (action === Ops.sleep || action === Ops.restart || action === Ops.wake) {
        if (!scalable || row.sleeping !== (action === Ops.wake)) return 409;
        if ((await tx`SELECT 1 FROM lobster_requests WHERE owner=${user.id} AND expires>now() LIMIT 1`).length) return 409;
        if (!await apply(user, row, action)) return 409;
        await tx`UPDATE lobster_runtimes SET sleeping=${action === Ops.sleep},last_active=${Date.now()},
          next_due=${row.next_due},generation=${row.generation},checked=0 WHERE owner=${user.id}`;
      } else return 400;
      await audit(tx, actor, action, user.id + (action === Ops.model ? '/' + model : action === Ops.assign ? '/' + data.id : ''));
      return 200;
    });
    return reply(status);
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}
