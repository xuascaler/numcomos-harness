import type postgres from 'postgres';

import { audit } from './center';

// Run only against the offline clone after verifying all new user volumes.
// Keep identities, provider assignments, pins, budget ledgers and audit history.
export async function migratePlatform(sql: postgres.Sql, owners: string[]) {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(185320617)`;
    await tx`LOCK TABLE lobster_runtimes, lobster_service_heartbeats, lobster_requests,
      lobster_model_calls, lobster_sessions, lobster_flows IN ACCESS EXCLUSIVE MODE NOWAIT`;
    await tx`ALTER TABLE lobster_runtimes ADD COLUMN IF NOT EXISTS managed_web boolean NOT NULL DEFAULT false`;
    const users = await tx`SELECT owner,managed_web FROM lobster_runtimes`;
    const expected = new Set(owners);
    if (!users.length || users.length !== expected.size || users.some(row => !expected.has(row.owner))) {
      throw new Error('Platform owner list must match the snapshot');
    }
    if (users.every(row => row.managed_web)) return 0;
    if (users.some(row => row.managed_web)) throw new Error('Mixed runtime modes');
    const busy = await tx`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM lobster_service_heartbeats WHERE seen>now()-interval '45 seconds') OR
      EXISTS (SELECT 1 FROM lobster_runtimes WHERE operation_until>now() OR change_id IS NOT NULL) OR
      EXISTS (SELECT 1 FROM lobster_requests WHERE expires>now()) OR
      EXISTS (SELECT 1 FROM lobster_model_calls WHERE NOT settled AND expires>now())`;
    if (busy.length) throw new Error('Platform snapshot has active work');
    await tx`DELETE FROM lobster_sessions`;
    await tx`DELETE FROM lobster_flows`;
    await tx`DELETE FROM lobster_requests`;
    await tx`UPDATE lobster_runtimes SET managed_web=true, sleeping=true, generation=NULL, metrics=NULL,
      checked=0, next_due=NULL, waking=false, operation_id=NULL, operation_until=NULL, failed_operation=NULL,
      operation_kind=NULL, starting=false, queued_start=NULL, prewarm_at=0, warm_until=0, hits=0,
      retry_at=0, faults=0, alert_state='', alerted=0, alert_retry=0`;
    await audit(tx, 'migration', 'managedWeb', String(users.length));
    return users.length;
  });
}
