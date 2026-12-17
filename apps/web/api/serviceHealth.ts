import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import { type ServiceHealth, ServiceRole } from '../contract';
import { pluginAlertRetentionMs, prunePluginAlerts } from './pluginHealth';

export async function provisionHealth(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_service_heartbeats(
    id uuid PRIMARY KEY, role text NOT NULL, seen timestamptz NOT NULL)`;
}

// Database time keeps replica counts consistent even when the nodes' clocks differ.
export function instanceHealth(sql: postgres.Sql) {
  const id = randomUUID();
  let cleanup = 0;
  return {
    async pulse(role: ServiceRole) {
      await sql`INSERT INTO lobster_service_heartbeats VALUES(${id},${role},clock_timestamp())
        ON CONFLICT(id) DO UPDATE SET seen=clock_timestamp()`;
      if (Date.now() >= cleanup) {
        cleanup = Date.now() + 3600000;
        await sql`DELETE FROM lobster_service_heartbeats WHERE seen<now()-interval '1 day'`;
        await sql`DELETE FROM lobster_requests WHERE expires<=now()`;
        await sql`DELETE FROM lobster_model_calls WHERE expires<now()-interval '1 day'`;
        await prunePluginAlerts(sql);
      }
    },
    async leave() {
      await sql`DELETE FROM lobster_service_heartbeats WHERE id=${id}`;
    },
  };
}

export async function serviceHealth(sql: postgres.Sql | postgres.TransactionSql, owners: string[]): Promise<ServiceHealth> {
  const [health] = await sql<ServiceHealth[]>`SELECT
    count(*) FILTER (WHERE role=${ServiceRole.control} AND seen>now()-interval '35 seconds')::int AS controls,
    count(*) FILTER (WHERE role=${ServiceRole.scheduler} AND seen>now()-interval '35 seconds')::int AS schedulers,
    max(seen) FILTER (WHERE role=${ServiceRole.scheduler}) AS "schedulerSeen",
    (SELECT count(*)::int FROM lobster_requests WHERE expires>now() AND owner IN ${sql(owners)}) AS requests,
    (SELECT count(*)::int FROM lobster_runtimes WHERE change_id IS NOT NULL AND owner IN ${sql(owners)}) AS changes,
    (SELECT count(*)::int FROM lobster_plugin_alerts WHERE retry IS NOT NULL AND NOT delivered
      AND at>${Date.now() - pluginAlertRetentionMs}) AS pending
    FROM lobster_service_heartbeats`;
  return health;
}
