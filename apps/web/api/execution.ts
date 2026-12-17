import { ModelRole, Phase, type RunLimits } from '../contract';
import type { Acquire } from './modelQueue';

export function limits(input?: unknown): RunLimits {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !['tokens', 'seconds', 'usd', 'priority'].includes(k))) throw new SyntaxError();
  const { seconds, tokens, usd, priority } = input as RunLimits;
  if ((seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > 180))
    || (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 1))
    || (usd !== undefined && (!Number.isFinite(usd) || usd <= 0))
    || (priority !== undefined && ![0, 1, 2].includes(priority))) throw new SyntaxError();
  return { tokens, seconds, usd, priority };
}

export function taskModels(models: string[]) {
  const routes = JSON.parse(process.env.TASK_MODELS || '{}');
  if (!routes || typeof routes !== 'object' || Array.isArray(routes) ||
    Object.entries(routes).some(([kind, id]) => !['scheduled', 'office', 'team'].includes(kind) ||
      typeof id !== 'string' || !models.includes(id))) throw new Error('Invalid TASK_MODELS');
  return routes as Partial<Record<'scheduled' | 'office' | 'team', string>>;
}

export function runBudget() {
  const env = process.env;
  const global = limits({
    seconds: Number(env.RUN_TIMEOUT_SECONDS ?? 180),
    tokens: env.RUN_MAX_TOKENS ? Number(env.RUN_MAX_TOKENS) : undefined,
    usd: env.RUN_MAX_USD ? Number(env.RUN_MAX_USD) : undefined,
  });
  const prices = JSON.parse(env.MODEL_PRICING || '{}');
  return (model: string, task: RunLimits = {}, used = 0, previous?: number | null) => {
    const rate = Object.hasOwn(prices, model) ? prices[model] : null;
    const usd = Math.min(global.usd ?? Infinity, task.usd ?? Infinity);
    const tokens = Math.min(global.tokens ?? Infinity, task.tokens ?? Infinity);
    let remaining = tokens - used, spent = previous ?? 0;
    return {
      seconds: Math.min(global.seconds!, task.seconds ?? 180),
      allowed: remaining >= 0 && (!Number.isFinite(usd) || (!!rate && spent <= usd && (!used || previous != null))),
      get amount() { return rate && (!used || previous != null) ? spent : null; },
      charge(input: number, output: number) {
        remaining -= input + output;
        if (rate) spent += (input * rate.input + output * rate.output) / 1000000;
        return remaining >= 0 && spent <= usd;
      },
    };
  };
}

// A DSH approval callback suspends the tool. Resolve it only after reacquiring the permit,
// even for denials (the model may continue after a denied tool). Concurrent callbacks share it.
export function turnPermit(acquire: Acquire, signal: AbortSignal, priority: number, phase: (value: Phase) => void) {
  let slot: (() => void) | undefined;
  let waiting: Promise<void> | undefined;
  const approvals = new Set<Promise<boolean>>();
  let closed = false;
  function release() { slot?.(); slot = undefined; }
  async function resume() {
    if (closed) throw new Error('Turn closed');
    signal.throwIfAborted();
    if (slot) return;
    if (!waiting) {
      phase(Phase.queue);
      waiting = acquire(ModelRole.main, signal, priority).then(grant => {
        if (closed || signal.aborted) { grant(); throw new Error('Turn ended'); }
        slot = grant;
      }).finally(() => { waiting = undefined; });
    }
    await waiting;
  }
  return {
    resume,
    async approval(ask: () => Promise<boolean>) {
      release();
      phase(Phase.approval);
      const question = ask();
      approvals.add(question);
      const allowed = await question.finally(() => approvals.delete(question));
      // Parallel tool approvals must all settle before the shared turn starts consuming a slot again.
      while (approvals.size && !closed && !signal.aborted) await Promise.allSettled(approvals);
      if (closed || signal.aborted) return false;
      await resume();
      phase(allowed ? Phase.tool : Phase.model);
      return allowed;
    },
    close() { closed = true; release(); },
  };
}
