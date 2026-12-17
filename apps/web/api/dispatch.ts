import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import type { Fleet } from '../contract';
import { type Lease, Purpose, type Runtime } from './runtimeLease';

export async function provisionDispatch(tx: postgres.TransactionSql) {
  await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS retry_at bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS faults integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS queued_start timestamptz,
    ADD COLUMN IF NOT EXISTS prewarm_at bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS warm_until bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS hits integer NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS window_start bigint NOT NULL DEFAULT 0`;
  await tx`CREATE INDEX IF NOT EXISTS runtime_poll ON lobster_runtimes(checked)
    WHERE (NOT sleeping OR waking) AND change_id IS NULL`;
  await tx`CREATE INDEX IF NOT EXISTS runtime_due ON lobster_runtimes(next_due)
    WHERE sleeping AND NOT paused AND change_id IS NULL`;
  await tx`CREATE INDEX IF NOT EXISTS runtime_hot ON lobster_runtimes(prewarm_at)
    WHERE sleeping AND NOT paused AND prewarm_at>0`;
  await tx`CREATE INDEX IF NOT EXISTS runtime_prewarm ON lobster_runtimes(warm_until)
    WHERE sleeping AND warm_until>0`;
}

// Acquire the same lease used by user requests in one short transaction. No pod calls under locks.
export async function claimBatch(sql: postgres.Sql, owners: string[], count: number, scalable: boolean, warmMs = 0): Promise<Lease[]> {
  if (!owners.length || count <= 0) return [];
  const now = Date.now();
  const id = randomUUID();
  const rows = await sql<Runtime[]>`WITH candidates AS (
    SELECT r.owner,a.enabled, (sleeping AND NOT paused AND ${scalable && warmMs > 0}
      AND prewarm_at BETWEEN ${now - 300000} AND ${now}) AS prewarm FROM lobster_runtimes r JOIN lobster_accounts a USING(owner)
    WHERE r.owner=ANY(${owners}::text[]) AND change_id IS NULL AND retry_at<=${now}
      AND (operation_until IS NULL OR operation_until<=now())
      AND ((NOT sleeping OR waking) AND checked<=${now - 2000}
        OR sleeping AND NOT paused AND next_due<=${now + 30000}
        OR sleeping AND NOT paused AND ${scalable && warmMs > 0} AND (warm_until>0 AND warm_until>${now}
          OR prewarm_at>0 AND prewarm_at BETWEEN ${now - 300000} AND ${now}))
      AND (enabled OR (${scalable} AND (NOT sleeping OR waking)))
    ORDER BY CASE WHEN enabled AND NOT paused AND next_due<=${now} THEN 0 ELSE 1 END,
      checked, r.owner LIMIT ${count} FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE lobster_runtimes r SET operation_id=${id},operation_kind=${Purpose.schedule},
    operation_until=now()+interval '45 seconds',starting=false,queued_start=NULL,
    prewarm_at=CASE WHEN c.prewarm THEN 0 ELSE prewarm_at END,
    warm_until=CASE WHEN c.prewarm THEN greatest(warm_until,${now + warmMs + 300000}::bigint) ELSE warm_until END
    FROM candidates c WHERE r.owner=c.owner RETURNING r.*,c.enabled`;
  return rows.map(row => ({ id, row }));
}

export async function dispatchMetrics(sql: postgres.Sql | postgres.TransactionSql, owners: string[], now = Date.now()) {
  const [row] = await sql<NonNullable<Fleet['dispatch']>[]>`SELECT
    count(*) FILTER (WHERE operation_kind=${Purpose.schedule} AND operation_until>now())::int AS polling,
    count(*) FILTER (WHERE queued_start IS NOT NULL AND NOT starting AND operation_until>now())::int AS queued,
    count(*) FILTER (WHERE starting AND operation_until>now())::int AS starting,
    count(*) FILTER (WHERE warm_until>${now})::int AS warm,
    count(*) FILTER (WHERE faults>0)::int AS faults,
    count(*) FILTER (WHERE next_due>0 AND next_due<=${now} AND NOT paused)::int AS overdue,
    greatest(0,${now}::bigint-min(next_due) FILTER (WHERE next_due>0 AND NOT paused))::float8 AS lag
    FROM lobster_runtimes JOIN lobster_accounts USING(owner) WHERE enabled AND owner=ANY(${owners}::text[])`;
  return row;
}
