import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Severity } from '../contract';
import type { Snapshot } from './monitoring';
import { hash, type Tenant } from './tenants';

// Cluster-wide gauges only. All names and label values are fixed here, never derived from user data.
export function exposition(snapshot: Snapshot) {
  const { services, dispatch, runtime, bill, ratios, alerts, pending } = snapshot;
  const lines: string[] = [];
  function gauge(key: string, description: string, values: number | Record<string, number>, label = '') {
    const name = 'lobster_' + key;
    lines.push('# HELP ' + name + ' ' + description, '# TYPE ' + name + ' gauge');
    for (const [dimension, value] of Object.entries(typeof values === 'number' ? { '': values } : values)) {
      if (!Number.isFinite(value)) throw new Error('Invalid metric ' + name);
      const suffix = label ? `{${label}="${dimension}"}` : '';
      lines.push(name + suffix + ' ' + value);
    }
  }
  gauge('snapshot_timestamp_seconds','Collection time in Unix seconds.',snapshot.at / 1000);
  gauge('service_replicas','Replicas with a recent heartbeat.',{ control:services.controls, scheduler:services.schedulers },'role');
  gauge('active_requests','Active proxy request leases.',services.requests);
  gauge('pending_changes','Runtime changes awaiting confirmation.',services.changes);
  gauge('pending_notifications','Queued or unacknowledged notifications.',{plugin:services.pending, operations:pending},'kind');
  gauge('runtime_accounts','Enabled accounts by state.',{
    awake:runtime.enabled-runtime.sleeping-runtime.stale, sleeping:runtime.sleeping, stale:runtime.stale,
  },'state');
  gauge('dispatch_accounts','Runtime counts by scheduler condition. Conditions may overlap.',{
    polling:dispatch.polling, starting:dispatch.starting, queued:dispatch.queued,
    warm:dispatch.warm, failing:dispatch.faults, overdue:dispatch.overdue,
  },'condition');
  gauge('dispatch_lag_seconds','Age of the oldest overdue schedule.',dispatch.lag / 1000);
  gauge('runs_running','Running or stopping runs in fresh samples.',runtime.running);
  gauge('runs_in_review','Runs awaiting review in last reported samples.',runtime.review);
  gauge('run_outcomes_24h','Rolling 24 hour counts from fresh runtimes. Missing delivery may overlap.',{
    done:runtime.done, failed:runtime.failed, missing:runtime.missing,
  },'outcome');
  gauge('workspace_pressure_accounts','Fresh workspaces exceeding 90 percent of quota.',runtime.quota);
  gauge('model_queue_depth','Waiting model turns from fresh runtimes.',runtime.queued);
  gauge('model_requests_active','Unexpired model reservations.',runtime.active);
  gauge('model_calls_month','UTC month attempts. Categories overlap.',{
    all:bill.calls, failed:bill.failures, estimated:bill.estimated, unpriced:bill.unpriced,
  },'kind');
  gauge('model_tokens','Input and output tokens including reservations.',{day:bill.dayTokens, month:bill.monthTokens},'period');
  gauge('model_cost_usd','Estimated charges including reservations, excluding unpriced calls.',{
    day:bill.dayUsd, month:bill.monthUsd,
  },'period');
  gauge('budget_max_ratio','Highest usage divided by the corresponding budget, zero without limits.',ratios,'field');
  const counts = { budget:0, backlog:0, exhausted:0 };
  for (const alert of alerts) {
    if (!alert.scope) counts.backlog++;
    else if (alert.severity === Severity.critical) counts.exhausted++;
    else counts.budget++;
  }
  gauge('alerts','Current budget warnings, exhausted budgets and backlog alerts.',counts,'kind');
  return lines.join('\n') + '\n';
}

export function exporter(token: string | undefined, users: Tenant[]) {
  if (token && (!/^[a-zA-Z0-9_-]{32,256}$/.test(token) ||
    users.some(u => u.loginHash === hash(token) || u.workerToken === token))) throw new Error('Invalid METRICS_TOKEN');
  const expected = Buffer.from(hash('Bearer ' + token), 'hex');
  return async (req: IncomingMessage, res: ServerResponse, read: () => Promise<Snapshot>) => {
    res.setHeader('cache-control', 'no-store');
    if (!token) return res.writeHead(404).end();
    if (req.method !== 'GET') return res.writeHead(405, {allow:'GET'}).end();
    if (!timingSafeEqual(Buffer.from(hash(req.headers.authorization ?? ''),'hex'),expected)) {
      return res.writeHead(401, {'www-authenticate':'Bearer'}).end();
    }
    const body = exposition(await read());
    res.writeHead(200, { 'content-type':'text/plain; version=0.0.4; charset=utf-8' });
    res.end(body);
  };
}
