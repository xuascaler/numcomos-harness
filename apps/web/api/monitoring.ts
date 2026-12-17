import { createHash } from 'node:crypto';

import type postgres from 'postgres';

import { BudgetField, type BudgetRule, type MonitorAlert, Pressure, Scope, Severity } from '../contract';
import { dispatchMetrics } from './dispatch';
import { serviceHealth } from './serviceHealth';

export function thresholds(env: Record<string, string | undefined> = {}) {
  function integer(key: string, fallback: number, max = 1000000) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + key);
    return value;
  }
  return {
    budgetPercent: integer('ALERT_BUDGET_PERCENT', 80, 100),
    [Pressure.overdue]: integer('ALERT_OVERDUE_COUNT', 10),
    [Pressure.lag]: integer('ALERT_LAG_SECONDS', 60),
    [Pressure.queued]: integer('ALERT_START_QUEUE', 8),
    [Pressure.models]: integer('ALERT_MODEL_QUEUE', 20),
  };
}
export type Thresholds = ReturnType<typeof thresholds>;
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const periods = [BudgetField.dayTokens, BudgetField.monthTokens, BudgetField.dayUsd, BudgetField.monthUsd] as const;
type Dimension = typeof periods[number];
type Totals = Record<Dimension, number> & {
  owner: string | null; team: string | null; provider: string | null;
  calls: number; failures: number; estimated: number; unpriced: number;
};
type RuntimeStats = {
  enabled: number; sleeping: number; stale: number; running: number; review: number; queued: number;
  failed: number; done: number; missing: number; active: number; quota: number;
};
const round = (value: number) => Math.round(value * 1e6) / 1e6;

// One grouping pass over this UTC month, including outstanding reservations. Zero-usage rules still count.
async function budgets(tx: postgres.TransactionSql, today: string, percent: number, alerts: MonitorAlert[]) {
  const month = today.slice(0, 7);
  const [{ rules }] = await tx<{ rules: BudgetRule[] }[]>`SELECT rules FROM lobster_policy WHERE id=1`;
  const rows = await tx<Totals[]>`SELECT owner,team,provider,
    coalesce(sum(input+output),0)::float8 AS "monthTokens",
    coalesce(sum(input+output) FILTER (WHERE day=${today}),0)::float8 AS "dayTokens",
    coalesce(sum(micros),0)::float8/1000000 AS "monthUsd",
    coalesce(sum(micros) FILTER (WHERE day=${today}),0)::float8/1000000 AS "dayUsd",
    coalesce(sum(calls),0)::float8 AS calls,coalesce(sum(failures),0)::float8 AS failures,
    coalesce(sum(estimated),0)::float8 AS estimated,coalesce(sum(unpriced),0)::float8 AS unpriced
    FROM lobster_bills WHERE day>=${month+'-01'} AND day<${month+'-99'}
    GROUP BY GROUPING SETS ((),(owner),(team),(provider))`;
  const key = (scope: Scope, name: string) => JSON.stringify([scope,name]);
  const totals = new Map<string, Totals>();
  for (const row of rows) {
    const scope = row.owner !== null ? Scope.user : row.team !== null ? Scope.team :
      row.provider !== null ? Scope.provider : Scope.enterprise;
    totals.set(key(scope,row.owner ?? row.team ?? row.provider ?? ''),row);
  }
  const ratios: Record<Dimension,number> = { dayTokens:0, monthTokens:0, dayUsd:0, monthUsd:0 };
  for (const rule of rules) {
    const row = totals.get(key(rule.scope,rule.name));
    for (const field of periods) {
      const limit = rule[field];
      if (!limit) continue;
      const value = row?.[field] ?? 0;
      ratios[field] = Math.max(ratios[field],value / limit);
      if (value * 100 < limit * percent) continue;
      const period = field === BudgetField.dayTokens || field === BudgetField.dayUsd ? today : month;
      alerts.push({ id: digest(rule.scope,rule.name,field,period), scope:rule.scope, name:rule.name, field,
        period, value, limit, threshold:round(limit * percent / 100),
        severity: value >= limit ? Severity.critical : Severity.warning });
    }
  }
  return { bill: totals.get(key(Scope.enterprise,''))!, ratios };
}

export async function collect(tx: postgres.TransactionSql, owners: string[], limits: Thresholds, at: number) {
  await tx`SET LOCAL statement_timeout='4s'`;
  const dispatch = await dispatchMetrics(tx,owners,at);
  const services = await serviceHealth(tx,owners);
  const [runtime] = await tx<RuntimeStats[]>`WITH samples AS (
    SELECT sleeping, metrics, NOT sleeping AND checked>=${at - 30000} AND metrics IS NOT NULL AS fresh
    FROM lobster_runtimes JOIN lobster_accounts USING(owner) WHERE enabled AND owner=ANY(${owners}::text[])
  ) SELECT count(*)::int AS enabled, count(*) FILTER (WHERE sleeping)::int AS sleeping,
    count(*) FILTER (WHERE NOT sleeping AND NOT fresh)::int AS stale,
    coalesce(sum((metrics->>'running')::int) FILTER (WHERE fresh),0)::int AS running,
    coalesce(sum((metrics->>'review')::int),0)::int AS review,
    coalesce(sum((metrics#>>'{queue,queued}')::int) FILTER (WHERE fresh),0)::int AS queued,
    coalesce(sum((metrics->>'failed')::int) FILTER (WHERE fresh),0)::int AS failed,
    coalesce(sum((metrics->>'done')::int) FILTER (WHERE fresh),0)::int AS done,
    coalesce(sum((metrics->>'missing')::int) FILTER (WHERE fresh),0)::int AS missing,
    count(*) FILTER (WHERE fresh AND (metrics#>>'{workspace,used}')::float8 >
      0.9 * (metrics#>>'{workspace,limit}')::float8)::int AS quota,
    (SELECT count(*)::int FROM lobster_model_calls WHERE NOT settled AND expires>now()) AS active
    FROM samples`;
  const alerts: MonitorAlert[] = [];
  const pressure = {
    [Pressure.overdue]: dispatch.overdue, [Pressure.lag]: dispatch.lag / 1000,
    [Pressure.queued]: dispatch.queued, [Pressure.models]: runtime.queued,
  };
  for (const field of Object.values(Pressure)) {
    const value = pressure[field], threshold = limits[field];
    if (value >= threshold) alerts.push({ id:digest(field), field, value, threshold, severity:Severity.critical });
  }
  const { bill, ratios } = await budgets(tx,new Date(at).toISOString().slice(0,10),limits.budgetPercent,alerts);
  const [{pending}] = await tx<{pending:number}[]>`SELECT count(*)::int AS pending FROM lobster_ops_alerts WHERE lease IS NOT NULL`;
  return { at, dispatch, services, runtime, bill, ratios, alerts, pending, limits };
}
export type Snapshot = Awaited<ReturnType<typeof collect>>;

export function sampler(sql: postgres.Sql, owners: string[], limits: Thresholds) {
  let cached: Snapshot | undefined;
  let reading: Promise<Snapshot> | undefined;
  return async (fresh = false) => {
    const now = Date.now();
    if (!fresh && cached && now - cached.at < 5000 && Math.floor(now / 86400000) === Math.floor(cached.at / 86400000)) return cached;
    reading ??= sql.begin('isolation level repeatable read read only', tx => collect(tx,owners,limits,now))
      .then(data => (cached = data)).finally(() => { reading = undefined; });
    return reading;
  };
}
