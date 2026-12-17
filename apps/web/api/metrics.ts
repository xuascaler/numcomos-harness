import { readFileSync, statfsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { Delivery, type Metrics, Progress, State } from '../contract';
import { historyStats } from './historyStorage';
import { workspaceStats } from './workspace';

function cgroup(file: string) {
  try { return readFileSync('/sys/fs/cgroup/' + file, 'utf8').trim(); }
  catch { return ''; }
}
function quantity(value?: string) {
  return value && /^\d+$/.test(value) ? Number(value) : null;
}

export function sampler(db: DatabaseSync, root: string, queue?: () => Metrics['queue']) {
  const prices: Record<string, { input: number; output: number }> = JSON.parse(process.env.MODEL_PRICING || '{}');
  if (!prices || typeof prices !== 'object' || Object.values(prices).some(rate =>
    !rate || ![rate.input, rate.output].every(n => Number.isFinite(n) && n >= 0))) throw new Error('Invalid MODEL_PRICING');
  let previous: { at: number; used: number } | undefined;
  let cached: Metrics | undefined;
  let details: Partial<Metrics> = {};
  let refreshAt = 0;
  let expires = 0;
  db.exec(`CREATE INDEX IF NOT EXISTS tool_history ON run_events(kind,seq);
    CREATE INDEX IF NOT EXISTS recent_runs ON task_runs(started)`);
  return (model: string, models: string[], mcp: number) => {
    const now = Date.now();
    if (cached && cached.model === model && now < expires) return cached;
    const used = quantity(/^usage_usec (\d+)/m.exec(cgroup('cpu.stat'))?.[1]);
    const [quota, period] = cgroup('cpu.max').split(' ').map(quantity);
    const cpu = previous && used !== null && used >= previous.used && now > previous.at
      ? (used - previous.used) / (now - previous.at) / 1000 : null;
    if (used !== null) previous = { at: now, used };
    let storage = null, capacity = null;
    try {
      const stat = statfsSync(root);
      capacity = stat.bsize * stat.blocks;
      storage = stat.bsize * (stat.blocks - stat.bfree);
    } catch { /* Unavailable on some volumes. */ }
    const since = now - 86400000;
    const totals = db.prepare(`SELECT count(*) FILTER (WHERE status=?) AS done,
      count(*) FILTER (WHERE status=?) AS failed, count(*) FILTER (WHERE status=?) AS cancelled,
      count(*) FILTER (WHERE delivery=?) AS delivered, count(*) FILTER (WHERE delivery=?) AS missing,
      sum(denied) AS denied, sum(timeouts) AS timeouts
      FROM task_runs WHERE started>=?`).get(State.done, State.failed, State.cancelled, Delivery.delivered, Delivery.missing, since)!;
    const pending = (state: string) => Number(db.prepare('SELECT count(*) AS n FROM task_runs WHERE status=?')
      .get(state)?.n);
    if (now >= refreshAt) {
      refreshAt = now + 60000;
      details = { history: historyStats(db) };
      try { details.workspace = workspaceStats(root); } catch { /* A file changed during the scan. */ }
    }
    cached = {
      ...details, queue: queue?.(),
      providers: db.prepare(`WITH slots AS (
          SELECT provider,sum(1-cancelled) AS admitted,sum(cancelled) AS cancelled,sum(wait) AS wait
          FROM model_slots WHERE at>=? GROUP BY provider
        ), usage AS (
          SELECT provider,sum(input) AS input,sum(output) AS output FROM model_usage WHERE at>=? GROUP BY provider
        ) SELECT provider,coalesce(admitted,0) AS admitted,coalesce(cancelled,0) AS cancelled,
          coalesce(wait,0) AS wait,coalesce(input,0) AS input,coalesce(output,0) AS output
          FROM slots FULL JOIN usage USING(provider)`).all(since, since) as Metrics['providers'],
      model, models, mcp, storage, capacity, cpu, cpuLimit: quota && period ? quota / period : null,
      memory: quantity(cgroup('memory.current')), memoryLimit: quantity(cgroup('memory.max')),
      tasks: Number(db.prepare('SELECT count(*) AS n FROM tasks').get()?.n),
      running: pending(State.running) + pending(State.cancelling), review: pending(State.review),
      done: Number(totals.done), failed: Number(totals.failed), cancelled: Number(totals.cancelled),
      delivered: Number(totals.delivered), missing: Number(totals.missing),
      denied: Number(totals.denied), timeouts: Number(totals.timeouts),
      recent: db.prepare(`SELECT id,status,started,delivery,denied,timeouts,taskId IS NOT NULL AS scheduled,failure
        FROM task_runs ORDER BY cursor DESC LIMIT 10`).all() as Metrics['recent'],
      tools: db.prepare('SELECT text AS name,at FROM run_events WHERE kind=? ORDER BY seq DESC LIMIT 10')
        .all(Progress.tool) as Metrics['tools'],
      usage: db.prepare(`SELECT model,sum(input) AS input,sum(output) AS output,count(*) AS calls
        FROM model_usage WHERE at>=? GROUP BY model`).all(since) as Metrics['usage'],
    };
    for (const item of cached.usage) {
      if (!Object.hasOwn(prices, item.model)) continue;
      const rate = prices[item.model];
      item.usd = (item.input * rate.input + item.output * rate.output) / 1000000;
    }
    expires = now + 10000;
    return cached;
  };
}
