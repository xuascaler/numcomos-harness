import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import type { MonitorAlert } from '../contract';
import { Alert } from './alerts';
import { collect, type Thresholds } from './monitoring';

export async function provisionMonitor(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_ops_alerts(
    id text PRIMARY KEY, details jsonb NOT NULL, sent text, sent_at bigint NOT NULL DEFAULT 0,
    lease uuid, retry_at bigint NOT NULL DEFAULT 0)`;
}

type Previous = { id: string; details: MonitorAlert; sent: string | null; sent_at: string; retry_at: string; lease: string | null };
type Delivery = { details: MonitorAlert; lease: string; resolved: boolean };

// Coordinate evaluations between schedulers. Delivery and acknowledgement happen after commit.
async function claim(sql: postgres.Sql, owners: string[], limits: Thresholds, at: number) {
  return sql.begin(async tx => {
    const [{ leader }] = await tx`SELECT pg_try_advisory_xact_lock(185320620) AS leader`;
    const batch: Delivery[] = [];
    if (!leader) return batch;
    const { alerts } = await collect(tx,owners,limits,at);
    const previous = await tx<Previous[]>`SELECT * FROM lobster_ops_alerts ORDER BY sent_at,id FOR UPDATE`;
    const outstanding = new Map(alerts.map(alert => [alert.id, alert]));
    const queue: { details: MonitorAlert; resolved: boolean }[] = [];
    for (const row of previous) {
      const active = outstanding.get(row.id);
      outstanding.delete(row.id);
      if (Number(row.retry_at) > at) continue;
      if (!row.lease && active?.severity === row.sent && Number(row.sent_at) > at - 1800000) continue;
      queue.push({details:active ?? row.details, resolved:!active});
    }
    for (const details of outstanding.values()) queue.push({ details, resolved:false });
    for (const entry of queue.slice(0,16)) {
      const lease = randomUUID();
      // Only the administrator view needs the actual account/department/provider name.
      const details = { ...entry.details };
      delete details.name;
      await tx`INSERT INTO lobster_ops_alerts(id,details,lease,retry_at)
        VALUES(${details.id},${tx.json(details)},${lease},${at+60000})
        ON CONFLICT(id) DO UPDATE SET details=excluded.details,lease=excluded.lease,retry_at=excluded.retry_at`;
      batch.push({ ...entry, details, lease });
    }
    return batch;
  });
}

export function monitorAlerts(sql: postgres.Sql, owners: string[], limits: Thresholds, url?: string) {
  return async (at = Date.now()) => {
    if (!url) return;
    const work = await claim(sql,owners,limits,at);
    const deliver = async ({details,lease,resolved}: Delivery) => {
      try {
        const response = await fetch(url, {
          method:'POST', redirect:'error', headers:{'content-type':'application/json'}, signal:AbortSignal.timeout(5000),
          body:JSON.stringify({ type:details.scope ? 'model.budget' : 'scheduler.backlog',
            ...details, status:resolved ? Alert.resolved : Alert.firing, at }),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Webhook rejected');
        if (resolved) {
          await sql`DELETE FROM lobster_ops_alerts WHERE id=${details.id} AND lease=${lease}`;
        } else {
          await sql`UPDATE lobster_ops_alerts SET sent=${details.severity},sent_at=${at},lease=NULL,retry_at=0
            WHERE id=${details.id} AND lease=${lease}`;
        }
      } catch { console.error('[Alerts] Operations delivery failed',details.id.slice(0,12)); }
    };
    for (let i=0;i<work.length;i+=4) await Promise.all(work.slice(i,i+4).map(deliver));
  };
}
