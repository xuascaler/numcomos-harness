import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type postgres from 'postgres';

import { Ops } from '../contract';

type Tx = postgres.TransactionSql;
export const Purpose = { request: 'request', schedule: 'schedule', wake: Ops.wake, sleep: Ops.sleep, restart: Ops.restart } as const;
export type Purpose = typeof Purpose[keyof typeof Purpose];
export type Authorize = (tx: Tx) => Promise<boolean>;
export type Runtime = {
  warm_until: string; owner: string; enabled: boolean; sleeping: boolean; generation: string | null; paused: boolean;
  selected: string | null; last_active: string; next_due: string | null; checked: string;
  metrics: { models: string[] } | null; operation_id: string | null; failed_operation: string | null;
  waking: boolean; occupied: boolean; change_id: string | null;
};
export type Lease = { row: Runtime; id: string };

export async function provisionLeases(tx: Tx) {
  await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS operation_id uuid,
    ADD COLUMN IF NOT EXISTS failed_operation uuid,
    ADD COLUMN IF NOT EXISTS operation_kind text, ADD COLUMN IF NOT EXISTS operation_until timestamptz,
    ADD COLUMN IF NOT EXISTS starting boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS waking boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS change_id uuid`;
}

export async function lockRuntime(tx: Tx, owner: string) {
  const [row] = await tx<Runtime[]>`SELECT r.owner,r.sleeping,r.generation,r.paused,r.selected,
    r.warm_until,r.last_active,r.next_due,r.checked,r.metrics,r.operation_id,r.failed_operation,r.waking,r.change_id,a.enabled,
    coalesce(operation_until>clock_timestamp(),false) AS occupied
    FROM lobster_runtimes r JOIN lobster_accounts a USING(owner)
    WHERE owner=${owner} FOR UPDATE OF r FOR SHARE OF a`;
  return row;
}

export async function hasRequests(sql: postgres.Sql | Tx, owner: string) {
  return !!(await sql`SELECT 1 FROM lobster_requests WHERE owner=${owner} AND expires>clock_timestamp() LIMIT 1`).length;
}

export function coordinator(sql: postgres.Sql, limit: number) {
  async function acquire(owner: string, purpose: Purpose, authorize?: Authorize) {
    const id = randomUUID();
    const deadline = Date.now() + 130000;
    let waitingFor: string | null = null;
    do {
      const result = await sql.begin(async tx => {
        if (authorize && !await authorize(tx)) return 403;
        const row = await lockRuntime(tx, owner);
        if (row.change_id || (!row.enabled && purpose !== Purpose.schedule)) return 409;
        if (waitingFor && waitingFor === row.failed_operation) return 503;
        if (row.occupied) {
          waitingFor = row.operation_id;
          return null;
        }
        if (purpose === Purpose.schedule) {
          if (!row.waking && ((row.sleeping && (row.paused || !row.next_due || Number(row.next_due) > Date.now() + 30000)) ||
            Number(row.checked) > Date.now() - 1000)) return 409;
          await tx`DELETE FROM lobster_requests WHERE owner=${owner} AND expires<=clock_timestamp()`;
        }
        if (authorize && (row.sleeping !== (purpose === Purpose.wake) || await hasRequests(tx, owner))) return 409;
        await tx`UPDATE lobster_runtimes SET operation_id=${id},operation_kind=${purpose},
          operation_until=clock_timestamp()+interval '45 seconds',starting=false,queued_start=NULL WHERE owner=${owner}`;
        return { id, row };
      });
      if (result !== null || purpose !== Purpose.request) return result ?? 409;
      await delay(150);
    } while (Date.now() < deadline);
    return 409;
  }

  // Recheck identity, generation and account state under the row lock before each dispatch or write.
  async function guarded<T>(lease: Lease, work: (tx: Tx) => Promise<T>) {
    const { id, row } = lease;
    return sql.begin(async tx => {
      const [current] = await tx`SELECT 1 FROM lobster_runtimes r JOIN lobster_accounts a USING(owner)
        WHERE owner=${row.owner} AND operation_id=${id} AND operation_until>clock_timestamp()
        AND enabled=${row.enabled} AND change_id IS NULL AND generation IS NOT DISTINCT FROM ${row.generation}
        FOR UPDATE OF r FOR SHARE OF a`;
      if (!current) throw new Error('Runtime lease lost');
      return work(tx);
    });
  }

  async function reserveStart(lease: Lease) {
    const until = Date.now() + 120000;
    await guarded(lease, async tx => {
      await tx`UPDATE lobster_runtimes SET queued_start=clock_timestamp() WHERE owner=${lease.row.owner}`;
    });
    do {
      const acquired = await guarded(lease, async tx => {
        // Serialize only the slot count and reservation, including across scheduler replicas.
        await tx`SELECT pg_advisory_xact_lock(185320618)`;
        const [row] = await tx`SELECT count(*) AS n FROM lobster_runtimes
          WHERE starting AND operation_until>clock_timestamp()`;
        if (Number(row.n) >= limit) return false;
        // Interactive requests go first. Waiting for ten seconds promotes background work too.
        const [first] = await tx`SELECT owner FROM lobster_runtimes WHERE queued_start IS NOT NULL
          AND NOT starting AND operation_until>clock_timestamp()
          ORDER BY (operation_kind=${Purpose.schedule} AND queued_start>now()-interval '10 seconds'),queued_start,owner LIMIT 1`;
        if (first?.owner !== lease.row.owner) return false;
        await tx`UPDATE lobster_runtimes SET starting=true,waking=true,operation_kind=${Purpose.wake}
          WHERE owner=${lease.row.owner}`;
        return true;
      });
      if (acquired) return;
      await delay(250);
    } while (Date.now() < until);
    throw new Error('Startup queue timeout');
  }

  async function perform(owner: string, purpose: Purpose, work: (lease: Lease) => Promise<number>, authorize?: Authorize, claimed?: Lease) {
    const lease = claimed ?? await acquire(owner, purpose, authorize);
    if (typeof lease === 'number') return lease;
    const renew = setInterval(() => {
      void sql`UPDATE lobster_runtimes SET operation_until=clock_timestamp()+interval '45 seconds'
        WHERE owner=${owner} AND operation_id=${lease.id} AND operation_until>clock_timestamp()`.catch(() => {});
    }, 10000);
    let completed = false;
    try {
      const status = await work(lease);
      completed = true;
      return status;
    } finally {
      clearInterval(renew);
      await sql`UPDATE lobster_runtimes SET operation_id=NULL,operation_kind=NULL,operation_until=NULL,starting=false,queued_start=NULL,
        faults=CASE WHEN ${completed} THEN 0 ELSE least(6,faults+1) END,
        retry_at=CASE WHEN ${completed} THEN 0 ELSE ${Date.now()}::bigint + least(60000,2000*(1<<faults)) END,
        failed_operation=CASE WHEN ${completed} THEN failed_operation ELSE operation_id END
        WHERE owner=${owner} AND operation_id=${lease.id}`;
    }
  }

  return { perform, guarded, reserveStart };
}
