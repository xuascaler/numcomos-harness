import type postgres from 'postgres';

import type { Metrics } from '../contract';
import { deliverPluginAlerts } from './pluginHealth';

export const Alert = { missing: 'deliveryMissing', denied: 'approvalDenied', timeouts: 'approvalTimeout', heartbeat: 'heartbeat', review: 'review', failed: 'failed', cpu: 'cpu', memory: 'memory',
  workspace: 'workspace', storage: 'storage', firing: 'firing', resolved: 'resolved' } as const;
type Sample = { owner: string; enabled: boolean; sleeping: boolean; checked: string; metrics: Metrics | null };

export function conditions(sample: Sample, now: number) {
  const m = sample.metrics;
  if (!sample.enabled || sample.sleeping) return [];
  if (!m || now - Number(sample.checked) > 60000) return [Alert.heartbeat];
  const high = (used: number | null, limit: number | null) => used !== null && limit && used > 0.9 * limit;
  const issues: string[] = [];
  if (m.review) issues.push(Alert.review);
  if (m.failed) issues.push(Alert.failed);
  if (m.missing) issues.push(Alert.missing);
  if (m.denied) issues.push(Alert.denied);
  if (m.timeouts) issues.push(Alert.timeouts);
  if (high(m.cpu, m.cpuLimit)) issues.push(Alert.cpu);
  if (high(m.memory, m.memoryLimit)) issues.push(Alert.memory);
  if (high(m.storage, m.capacity)) issues.push(Alert.storage);
  if (m.workspace && high(m.workspace.used, m.workspace.limit)) issues.push(Alert.workspace);
  return issues;
}

export function notifier(sql: postgres.Sql, url?: string) {
  if (url && (new URL(url).protocol !== 'https:' || new URL(url).username || new URL(url).password)) {
    throw new Error('Invalid ALERT_WEBHOOK_URL');
  }
  // Give new workers time to report before alerting.
  const start = Date.now();
  return async (owners: string[], now = Date.now()) => {
    if (!url) return;
    await deliverPluginAlerts(sql, url, now);
    const samples = await sql<Sample[]>`SELECT owner,enabled,sleeping,checked,metrics FROM lobster_runtimes
      JOIN lobster_accounts USING(owner) WHERE owner IN ${sql(owners)}`;
    for (const row of samples) {
      const reasons = conditions(row, now);
      if (reasons.includes(Alert.heartbeat) && now - start < 120000) continue;
      const state = reasons.join(',');
      // Each scheduler competes for a short delivery lease. No network I/O under the DB lock.
      const [claim] = await sql`UPDATE lobster_runtimes SET alert_retry=${now + 30000} WHERE owner=${row.owner}
        AND alert_retry<=${now} AND (alert_state<>${state} OR (${!!state} AND alerted<=${now - 1800000}))
        RETURNING owner`;
      if (!claim) continue;
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ owner: row.owner, status: state ? Alert.firing : Alert.resolved, reasons, at: now }),
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error();
        await sql`UPDATE lobster_runtimes SET alert_state=${state},alerted=${now},alert_retry=0 WHERE owner=${row.owner}`;
      } catch {
        console.error('[Alerts] Webhook delivery failed', row.owner);
      }
    }
  };
}
