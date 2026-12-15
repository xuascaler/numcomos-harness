import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import { ChangeState, type ConfigIntent, Ops } from '../contract';
import { audit } from './center';
import { changeFor, PatchRejected, type Settings } from './kubernetes';
import { findProvider, unlock } from './providers';
import { type Authorize, hasRequests, lockRuntime } from './runtimeLease';

type Tx = postgres.TransactionSql;
type Target = Omit<ConfigIntent, 'state' | 'operationId'>;
type RecordRow = { id: string; generation: string | null; intent: Target; state: ChangeState };
type Data = Record<string, unknown>;

export async function provisionChanges(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_changes(
    id uuid PRIMARY KEY, owner text NOT NULL REFERENCES lobster_runtimes ON DELETE CASCADE,
    actor text NOT NULL, generation text, intent jsonb NOT NULL, state text NOT NULL,
    created timestamptz NOT NULL DEFAULT clock_timestamp(), resolved timestamptz)`;
  await tx`CREATE UNIQUE INDEX IF NOT EXISTS unresolved_change ON lobster_changes(owner) WHERE resolved IS NULL`;
}

export function isConfiguration(action: string): action is Target['action'] {
  return action === Ops.assign || action === Ops.provider || action === Ops.resetProvider || action === Ops.quota;
}

// A controller can disappear after sending a patch. Expiry permits review only, never replay.
export function visibleState(sql: postgres.Sql | Tx) {
  return sql`CASE WHEN c.state=${ChangeState.applying} AND c.created<=clock_timestamp()-interval '30 seconds'
    THEN ${ChangeState.review}::text ELSE c.state END`;
}

async function resolve(tx: Tx, owner: string, actor: string, id: string, applied: boolean, manual: boolean) {
  const runtime = await lockRuntime(tx, owner);
  if (runtime.change_id !== id || !runtime.sleeping || runtime.waking || runtime.occupied) return 409;
  const [change] = await tx<RecordRow[]>`SELECT id,generation,intent,${visibleState(tx)} AS state
    FROM lobster_changes c WHERE id=${id} AND owner=${owner} AND resolved IS NULL FOR UPDATE`;
  if (!change || change.state !== (manual ? ChangeState.review : ChangeState.applying) ||
      change.generation !== runtime.generation || (!manual && !runtime.enabled)) return 409;
  const target = change.intent;
  if (applied) {
    if (target.action === Ops.quota) {
      await tx`UPDATE lobster_runtimes SET cpu_limit=${target.cpu},memory_limit=${target.memory} WHERE owner=${owner}`;
    } else {
      await tx`UPDATE lobster_runtimes SET provider_id=${target.provider},provider_revision=${target.revision},
        selected=NULL,metrics=NULL,checked=0,endpoint=${target.endpoint} WHERE owner=${owner}`;
    }
  }
  await tx`UPDATE lobster_changes SET state=${applied ? ChangeState.applied : ChangeState.notApplied},
    resolved=clock_timestamp() WHERE id=${id}`;
  await tx`UPDATE lobster_runtimes SET change_id=NULL WHERE owner=${owner} AND change_id=${id}`;
  const action = manual ? (applied ? Ops.confirmApplied : Ops.confirmNotApplied) : (applied ? target.action : Ops.rejected);
  await audit(tx, actor, action, owner + '/' + id);
  return 200;
}

export async function configure(sql: postgres.Sql, settings: Settings, authorize: Authorize, owner: string,
  actor: string, action: string, data: Data) {
  const manual = action === Ops.confirmApplied || action === Ops.confirmNotApplied;
  const id = data.operationId === undefined && !manual ? randomUUID() : data.operationId;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return 400;
  if (manual) {
    return sql.begin(async tx => {
      if (!await authorize(tx)) return 403;
      return resolve(tx, owner, actor, id, action === Ops.confirmApplied, true);
    });
  }
  if (!isConfiguration(action)) return 400;
  const result = await sql.begin(async tx => {
    if (!await authorize(tx)) return 403;
    const row = await lockRuntime(tx, owner);
    if (!row.enabled || !row.sleeping || row.waking || row.occupied || row.change_id || await hasRequests(tx, owner)) return 409;
    const { vault, endpoints } = settings;
    const profile = action === Ops.assign ? await findProvider(tx, data) : undefined;
    if (action === Ops.assign && !profile) return 409;
    if (profile && (!vault || !endpoints.includes(profile.endpoint))) return 403;
    const change = profile ? {
      action: Ops.provider, providerId: profile.id, endpoint: profile.endpoint, models: profile.models, key: unlock(vault!, profile),
    } as const : changeFor(action, data, endpoints);
    if (!change) return 400;
    // Explicit projection: a raw patch or its key must never enter the journal or dashboard.
    const intent: Target = {
      action, endpoint: change.action === Ops.provider ? change.endpoint : null,
      provider: profile?.id ?? null, revision: profile?.revision ?? null,
      cpu: change.action === Ops.quota ? change.cpu : null, memory: change.action === Ops.quota ? change.memory : null,
    };
    const inserted = await tx`INSERT INTO lobster_changes(id,owner,actor,generation,intent,state)
      VALUES(${id},${owner},${actor},${row.generation},${tx.json(intent)},${ChangeState.applying})
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!inserted.length) return 409;
    await tx`UPDATE lobster_runtimes SET change_id=${id} WHERE owner=${owner}`;
    await audit(tx, actor, Ops.intent, owner + '/' + action + '/' + id);
    return change;
  });
  if (typeof result === 'number') return result;
  let rejected = false;
  try {
    try { await settings.patch(owner, result, id); }
    catch (error) {
      if (!(error instanceof PatchRejected)) throw error;
      rejected = true;
    }
    const status = await sql.begin(tx => resolve(tx, owner, actor, id, !rejected, false));
    if (status !== 200) throw new Error('Configuration changed during update');
    return rejected ? 503 : 200;
  } catch {
    // If this write also fails the durable applying record still blocks dispatch.
    await sql`UPDATE lobster_changes SET state=${ChangeState.review}
      WHERE id=${id} AND resolved IS NULL AND state=${ChangeState.applying}`;
    return 503;
  }
}
