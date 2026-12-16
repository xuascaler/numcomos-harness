import type { IncomingMessage } from 'node:http';

import type postgres from 'postgres';

import { defaultPolicy, PluginAction, PluginEvent, type PluginHealth, Signal, type Trial, type TrialMetrics } from '../uiPlugins';
import { audit, input, Invalid } from './center';
import { change, type Registry, view } from './pluginReleases';
import { hash } from './tenants';

export async function provisionPluginHealth(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_plugin_reports(
    plugin text, batch integer, actor text, applied boolean NOT NULL, used boolean NOT NULL,
    failed boolean NOT NULL, issue boolean NOT NULL, PRIMARY KEY(plugin,batch,actor))`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_plugin_alerts(
    plugin text, batch integer, details jsonb NOT NULL, at bigint NOT NULL,
    delivered boolean NOT NULL DEFAULT false, retry bigint, PRIMARY KEY(plugin,batch))`;
}

export const pluginAlertRetentionMs = 30 * 86400000;

export async function prunePluginAlerts(sql: postgres.Sql) {
  // A long-running trial still needs its deduplication key after it leaves the recent alerts list.
  await sql`DELETE FROM lobster_plugin_alerts a WHERE at<${Date.now() - pluginAlertRetentionMs}
    AND NOT EXISTS (SELECT 1 FROM lobster_plugin_reports r WHERE r.plugin=a.plugin AND r.batch=a.batch)`;
}

function trials(row: Registry, actor = '') {
  return view(row, true, actor).items.flatMap(({ enabled, rollout }) => {
    if (!enabled || !rollout) return [];
    const { id, version } = rollout.manifest;
    return [{ id, version, batch: rollout.batch ?? 0, included: rollout.included, policy: rollout.policy ?? defaultPolicy }];
  });
}

export async function clearEndedReports(tx: postgres.TransactionSql, row: Registry) {
  const active = trials(row).map(({ id, batch }) => ({ id, batch }));
  await tx`DELETE FROM lobster_plugin_reports r WHERE NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(${tx.json(active)}) AS a(id text,batch integer)
    WHERE a.id=r.plugin AND a.batch=r.batch)`;
}

type Totals = Pick<TrialMetrics, 'reported' | 'applied' | 'used' | 'failed' | 'issues'>;
async function totals(tx: postgres.TransactionSql, trial: Trial): Promise<Totals> {
  const [counts] = await tx<Totals[]>`SELECT count(*)::int AS reported,
    count(*) FILTER (WHERE applied)::int AS applied, count(*) FILTER (WHERE used)::int AS used,
    count(*) FILTER (WHERE failed OR issue)::int AS failed, count(*) FILTER (WHERE issue)::int AS issues
    FROM lobster_plugin_reports WHERE plugin=${trial.id} AND batch=${trial.batch}`;
  return counts;
}

async function dashboard(tx: postgres.TransactionSql, webhook: boolean): Promise<PluginHealth> {
  const [row] = await tx<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins WHERE id=1`;
  const current = [];
  for (const { id, version, batch, policy } of trials(row)) {
    current.push({ id, version, batch, policy, ...await totals(tx, { id, version, batch }) });
  }
  const alerts = await tx`SELECT details,at,delivered,retry FROM lobster_plugin_alerts
    WHERE at>${Date.now() - pluginAlertRetentionMs} ORDER BY at DESC LIMIT 10`;
  return { current, webhook, alerts: alerts.map(a => ({
    ...a.details, at: Number(a.at), delivered: a.delivered, queued: a.retry !== null && !a.delivered,
  })) };
}

export async function pluginHealth(sql: postgres.Sql, req: IncomingMessage, actor: string, admin: boolean, webhook: boolean,
  authorize: (tx: postgres.TransactionSql) => Promise<boolean>, reply: (status: number, data?: object) => void) {
  if (req.method === 'GET') {
    if (!admin) return reply(403);
    return reply(200, await sql.begin('isolation level repeatable read read only', tx => dashboard(tx, webhook)));
  }
  if (req.method !== 'POST') return reply(405);
  try {
    const data = await input(req);
    const event = data.event as Signal;
    if (!Object.values(Signal).includes(event) || Object.keys(data).some(k => !['id', 'version', 'batch', 'event'].includes(k))
      || typeof data.id !== 'string' || typeof data.version !== 'string' || !Number.isSafeInteger(data.batch)) return reply(400);
    const result = await sql.begin(async tx => {
      if (!await authorize(tx)) return { status: 403 };
      // Serialize the final threshold check with promotions and audience changes across controllers.
      const [row] = await tx<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins WHERE id=1 FOR UPDATE`;
      const trial = trials(row, actor).find(t => t.included && t.id === data.id && t.version === data.version && t.batch === data.batch);
      if (!trial) return { status: 409 };
      const { id, version, batch, policy } = trial;
      const digest = hash(JSON.stringify([id, batch, actor]));
      const used = event === Signal.used;
      const inserted = await tx`INSERT INTO lobster_plugin_reports AS r VALUES(
        ${id},${batch},${digest},${event === Signal.applied || used},${used},${event === Signal.failed},${event === Signal.issue})
        ON CONFLICT(plugin,batch,actor) DO UPDATE SET
          applied=r.applied OR excluded.applied,used=r.used OR excluded.used,
          failed=r.failed OR excluded.failed,issue=r.issue OR excluded.issue
        WHERE (excluded.applied AND NOT r.applied) OR (excluded.used AND NOT r.used)
          OR (excluded.failed AND NOT r.failed) OR (excluded.issue AND NOT r.issue) RETURNING 1`;
      if (!inserted.length) return { status: 200 };
      const counts = await totals(tx, trial);
      if (counts.reported < policy.minimum || counts.failed * 100 < counts.reported * policy.failurePercent) return { status: 200 };
      const rolledBack = policy.autoRollback;
      const details = { id, version, batch, policy, ...counts, rolledBack };
      const alert = await tx`INSERT INTO lobster_plugin_alerts(plugin,batch,details,at,retry)
        VALUES(${id},${batch},${tx.json(details)},${Date.now()},${webhook ? 0 : null})
        ON CONFLICT DO NOTHING RETURNING 1`;
      if (!alert.length) return { status: 200 };
      const system = 'system:rollout';
      if (rolledBack) {
        const next = change(row, { action: PluginAction.withdraw, revision: row.revision, id, version }, system);
        if (next.status !== 200) throw new Error('Cannot withdraw trial');
        await tx`UPDATE lobster_ui_plugins SET revision=${next.row.revision},payload=${next.row.payload} WHERE id=1`;
        await clearEndedReports(tx, next.row);
      }
      await audit(tx, system, rolledBack ? PluginEvent.autoRollback : PluginEvent.alert,
        `${id}@${version} #${batch} · ${counts.failed}/${counts.reported}`);
      return { status: 200, rolledBack };
    });
    return reply(result.status, { rolledBack: result.rolledBack });
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}

// Claim one delivery at a time. A failed or interrupted attempt may be retried by another scheduler.
export async function deliverPluginAlerts(sql: postgres.Sql, url: string, now: number) {
  for (let i = 0; i < 5; i++) {
    const [alert] = await sql`UPDATE lobster_plugin_alerts SET retry=${now + 60000}
      WHERE (plugin,batch)=(SELECT plugin,batch FROM lobster_plugin_alerts WHERE NOT delivered AND retry<=${now}
        AND at>${now - pluginAlertRetentionMs}
        ORDER BY at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING plugin,batch,details,at`;
    if (!alert) return;
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: PluginEvent.alert, ...alert.details, at: Number(alert.at) }), signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      if (!response.ok) throw new Error();
      await sql`UPDATE lobster_plugin_alerts SET delivered=true WHERE plugin=${alert.plugin} AND batch=${alert.batch}`;
    } catch {
      console.error('[Alerts] Plugin notification failed', alert.plugin);
    }
  }
}
