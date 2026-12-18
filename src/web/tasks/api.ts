import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { WeixinReportDelivery } from '../../main/ipcHandlers/scheduledTask/weixinReportDelivery';
import { computeNextRunAtMs, LobsterScheduler, type LobsterSchedulerExecutor } from '../../main/scheduledTask/lobsterScheduler';
import { DeliveryMode, PayloadKind, ScheduleKind, SessionTarget, TaskStatus, WakeMode } from '../../scheduledTask/constants';
import type { RunFilter, Schedule, ScheduledTask, ScheduledTaskInput } from '../../scheduledTask/types';
import { AgentId } from '../../shared/agent/constants';
import { sanitizeWeixinDeliveryError } from '../../shared/im/weixin';
import { AgentError } from '../agent/constants';
import type { AgentOptions } from '../agent/store';
import { AGENT_HEADER } from '../workspaces/constants';
import { ALL_TASKS_HEADER, type Task, TaskError, TaskRoute, TaskSchedule } from './constants';
import { announceDelivery, validTimeout, validWebhook } from './options';
import { nextRun, parseTask } from './schedule';

type ValidateCwd = (path: string) => string;
const Method = { Get: 'GET', Post: 'POST' } as const;
const TICK_MS = 5000;

function fail(error: string, status = 400) {
  return Response.json({ error }, { status });
}

function fromLegacy(data: Record<string, unknown>, agentId: string, enabled = true): ScheduledTaskInput | undefined {
  const legacy = parseTask(data);
  if (!legacy) return;
  const [hour, minute] = legacy.time.split(':').map(Number);
  const next = nextRun(legacy, Date.now());
  if (!next && enabled) return;
  const schedule: Schedule = legacy.schedule === TaskSchedule.Once
    ? { kind: ScheduleKind.At, at: next ? new Date(next).toISOString() : legacy.date + 'T' + legacy.time }
    : { kind: ScheduleKind.Cron, expr: [minute, hour, '*', '*', legacy.weekday ?? '*'].join(' ') };
  return {
    name: legacy.title, description: '', schedule, enabled, agentId, wakeMode: WakeMode.Now,
    sessionTarget: SessionTarget.Isolated, payload: { kind: PayloadKind.AgentTurn, message: legacy.prompt },
  };
}

function scheduleOf(value: Schedule): Schedule | undefined {
  switch (value?.kind) {
    case ScheduleKind.At:
      if (typeof value.at === 'string' && Number.isFinite(Date.parse(value.at))) return { kind: value.kind, at: value.at };
      return;
    case ScheduleKind.Every:
      if (!Number.isSafeInteger(value.everyMs) || value.everyMs < TICK_MS) return;
      return { kind: value.kind, everyMs: value.everyMs, anchorMs: Number.isSafeInteger(value.anchorMs) ? value.anchorMs : undefined };
    case ScheduleKind.Cron:
      if (typeof value.expr !== 'string' || value.expr.length > 256) return;
      if (value.tz && (typeof value.tz !== 'string' || value.tz.length > 128)) return;
      return { kind: value.kind, expr: value.expr, tz: value.tz || undefined };
  }
}

function taskInput(data: ScheduledTaskInput, agentId: string, validate?: ValidateCwd): ScheduledTaskInput | undefined {
  const { payload, name, description = '', enabled = true } = data;
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || typeof enabled !== 'boolean'
    || typeof description !== 'string' || description.length > 4000 || (data.agentId && data.agentId !== agentId)
    || data.sessionKey || (data.delivery && !Object.values(DeliveryMode).includes(data.delivery.mode))
    || payload?.kind !== PayloadKind.AgentTurn || typeof payload.message !== 'string'
    || !payload.message.trim() || payload.message.length > 64_000) return;
  const { timeoutSeconds, workingDirectory } = payload;
  if (timeoutSeconds !== undefined && !validTimeout(timeoutSeconds)) throw new Error(TaskError.Timeout);
  if (workingDirectory !== undefined && typeof workingDirectory !== 'string') throw new Error(TaskError.Directory);
  let cwd = workingDirectory?.trim();
  if (workingDirectory?.trim()) {
    try {
      if (!validate) throw new Error(TaskError.Directory);
      cwd = validate(workingDirectory.trim());
    } catch { throw new Error(TaskError.Directory); }
  }
  const announcement = data.delivery?.mode === DeliveryMode.Announce ? announceDelivery(data.delivery) : undefined;
  if (data.delivery?.mode === DeliveryMode.Announce && !announcement) throw new Error(TaskError.Channel);
  const webhook = data.delivery?.mode === DeliveryMode.Webhook;
  const to = data.delivery?.to;
  if (webhook && (!to || !validWebhook(to))) throw new Error(TaskError.Webhook);
  if (payload.model !== undefined && (typeof payload.model !== 'string' || payload.model.length > 256)) return;
  const schedule = scheduleOf(data.schedule);
  if (!schedule) return;
  try {
    const next = computeNextRunAtMs(schedule, Date.now());
    if (!next && (enabled || schedule.kind !== ScheduleKind.At)) return;
  } catch { return; }
  return {
    name: name.trim(), description, enabled, schedule, agentId, wakeMode: WakeMode.Now,
    sessionTarget: SessionTarget.Isolated,
    delivery: announcement ?? (webhook ? { mode: DeliveryMode.Webhook, to: to?.trim() } : { mode: DeliveryMode.None }),
    payload: { kind: PayloadKind.AgentTurn, message: payload.message.trim(),
      model: payload.model?.trim() || undefined, workingDirectory: cwd, timeoutSeconds },
  };
}

/** Import the early web-only database once. The native scheduler is the sole job runner. */
function migrate(db: Database.Database, scheduler: LobsterScheduler, agentId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()) return;
  db.transaction(() => {
    for (const row of db.prepare('SELECT * FROM tasks').all() as Task[]) {
      const { title, prompt, time, date, weekday, schedule } = row;
      const input = fromLegacy({ title, prompt, time, date, weekday, schedule }, agentId, false);
      if (!input) continue;
      input.enabled = Boolean(row.enabled && nextRun(row, Date.now()));
      scheduler.importLegacyJobs([{ id: row.id, input, state: {
        lastRunAtMs: row.lastRunAt, lastError: row.lastError,
        lastStatus: row.lastError ? TaskStatus.Error : row.lastRunAt ? TaskStatus.Success : null,
      } }]);
      if (row.lastRunAt) {
        scheduler.importLegacyRuns([{
          id: row.id, taskId: row.id, sessionId: row.lastSessionId,
          status: row.lastError ? TaskStatus.Error : TaskStatus.Success, startedAt: new Date(row.lastRunAt).toISOString(),
        }]);
      }
    }
    db.exec('ALTER TABLE tasks RENAME TO tasks_web_backup');
  })();
}

function runFilters(value: RunFilter = {}) {
  const result: RunFilter = {};
  if (value.status && Object.values(TaskStatus).includes(value.status)) result.status = value.status;
  for (const key of ['startDate', 'endDate'] as const) {
    const date = value[key];
    if (typeof date !== 'string' || !date) continue;
    const at = new Date(date.length === 10 ? date + (key === 'startDate' ? 'T00:00:00' : 'T23:59:59.999') : date);
    if (Number.isFinite(at.getTime())) result[key] = at.toISOString();
  }
  return result;
}

interface TaskRouting {
  paused?(): boolean;
  normalize(input: ScheduledTaskInput): void;
  canUse(id: string): boolean;
}

// Node has no Electron powerMonitor. Detect suspend by the missed timer ticks.
class LocalScheduler extends LobsterScheduler {
  paused?: () => boolean;
  private previous = Date.now();
  override async tick() {
    if (this.paused?.()) return;
    const now = Date.now();
    if (now - this.previous > 30_000) this.reconcileMissedJobs();
    this.previous = now;
    return super.tick();
  }
}

export function createTaskApi(
  dataDir: string, executor: LobsterSchedulerExecutor, defaultAgentId: string = AgentId.Main, validate?: ValidateCwd,
  imDelivery?: AgentOptions['imDelivery'], routing?: TaskRouting,
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dataDir, 'tasks.sqlite'));
  let closed = false;
  const Scheduler = routing ? LocalScheduler : LobsterScheduler;
  const scheduler = new Scheduler({
    db, tickIntervalMs: routing ? undefined : TICK_MS,
    async executor(task, signal, runId) {
      if (closed || task.payload.kind !== PayloadKind.AgentTurn || (!routing && task.agentId !== defaultAgentId)) return { stopped: true };
      return executor(task, signal, runId);
    },
  });
  const reports = new WeixinReportDelivery({
    getJob: async id => scheduler.getTask(id),
    listRuns: async (id, limit, offset) => scheduler.listRuns(id, limit, offset),
    send: async ({ channel, accountId, to, message }) => {
      const bridge = imDelivery?.().channelsBridge;
      if (!bridge) throw new Error(TaskError.Channel);
      const result = await bridge.sendProactiveMessage({ platform: channel, instanceId: accountId, chatId: to, text: message });
      return result && typeof result === 'object' && 'messageId' in result && typeof result.messageId === 'string'
        ? { messageId: result.messageId } : {};
    },
  });
  migrate(db, scheduler, defaultAgentId);
  const missed = scheduler.listTasks().filter(task => task.enabled && task.state.nextRunAtMs !== null
    && task.state.nextRunAtMs < Date.now() - TICK_MS);
  if (scheduler instanceof LocalScheduler) scheduler.paused = routing?.paused;
  scheduler.start();
  for (const task of missed) {
    db.prepare("UPDATE lobster_scheduled_tasks SET state_json=json_set(state_json,'$.lastError',?) WHERE id=?")
      .run(TaskError.Missed, task.id);
  }

  function present(task: ScheduledTask) {
    const { state } = task;
    const lastSessionId = scheduler.listRuns(task.id, 1)[0]?.sessionId ?? null;
    return {
      ...task, running: state.runningAtMs !== null, lastSessionId,
      nextRunAt: state.nextRunAtMs, lastRunAt: state.lastRunAtMs,
      lastError: state.lastError ?? (state.lastStatus === TaskStatus.Stopped ? TaskError.Interrupted : null),
    };
  }

  async function dispatch(request: Request) {
    if (closed) return fail(AgentError.Busy, 503);
    const path = new URL(request.url).pathname;
    const agentId = (routing && request.headers.get(AGENT_HEADER)) || defaultAgentId;
    const all = !!routing && request.headers.get(ALL_TASKS_HEADER) === '1';
    const visible = (item?: ScheduledTask | null) => !!item && (all || (item.agentId || defaultAgentId) === agentId);
    function prepare(data: ScheduledTaskInput) {
      const chosen = (all && data.agentId) || agentId;
      const input = taskInput(data, chosen, validate);
      if (!input || !routing) return input;
      routing.normalize(input);
      return routing.canUse(input.agentId || defaultAgentId) ? input : undefined;
    }
    if (path === TaskRoute.List && request.method === Method.Get) {
      return Response.json({ tasks: scheduler.listTasks().filter(visible).map(present) });
    }
    if (request.method !== Method.Post) return fail(AgentError.InvalidInput, 405);
    const body = await request.json().catch((): null => null);
    if (closed) return fail(AgentError.Busy, 503);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(AgentError.InvalidInput);
    if ((path === TaskRoute.ResendWeixinReport || path === TaskRoute.Runs) && body.taskId !== undefined
      && (typeof body.taskId !== 'string' || !visible(scheduler.getTask(body.taskId)))) return fail(AgentError.NotFound, 404);
    if (path === TaskRoute.ResendWeixinReport) {
      try {
        await reports.resend(body.taskId, body.runId);
        return Response.json({ success: true });
      } catch (error) { return Response.json({ success: false, error: sanitizeWeixinDeliveryError(error) }); }
    }
    if (path === TaskRoute.Create) {
      const input = typeof body.schedule === 'string' ? fromLegacy(body, agentId) : prepare(body);
      if (!input) return fail(AgentError.InvalidInput);
      return Response.json({ task: present(scheduler.createTask(input)) });
    }
    if (path === TaskRoute.Runs) {
      const limit = Number.isSafeInteger(body.limit) ? Math.max(1, Math.min(500, body.limit)) : 50;
      const offset = Number.isSafeInteger(body.offset) ? Math.max(0, body.offset) : 0;
      const filter = runFilters(body.filter ?? {});
      if (routing && !all && !body.taskId) {
        const owned = new Set(scheduler.listTasks().filter(visible).map(task => task.id));
        const runs = scheduler.listAllRuns(-1, 0, filter).filter(run => owned.has(run.taskId)).slice(offset, offset + limit);
        return Response.json({ runs });
      }
      return Response.json(typeof body.taskId === 'string'
        ? { runs: scheduler.listRuns(body.taskId, limit, offset, filter), count: scheduler.countRuns(body.taskId) }
        : { runs: scheduler.listAllRuns(limit, offset, filter) });
    }
    if (path === TaskRoute.Session && (typeof body.runId === 'string' || typeof body.sessionId === 'string')) {
      const byRun = typeof body.runId === 'string';
      const row = db.prepare(`SELECT session_id,task_id FROM lobster_scheduled_task_runs
        WHERE ${byRun ? 'id' : 'session_id'} = ? ORDER BY started_at DESC LIMIT 1`).get(byRun ? body.runId : body.sessionId) as
        { session_id?: string; task_id: string } | undefined;
      const task = row && scheduler.getTask(row.task_id);
      return Response.json(visible(task) ? { sessionId: row?.session_id ?? null, agentId: task?.agentId } : { sessionId: null });
    }
    if (typeof body.id !== 'string') return fail(AgentError.InvalidInput);
    const task = scheduler.getTask(body.id);
    if (!task || !visible(task)) return fail(AgentError.NotFound, 404);
    if (path === TaskRoute.Stop) return Response.json({ ok: scheduler.stopTask(task.id) });
    if (task.state.runningAtMs !== null) return fail(AgentError.Busy, 409);
    switch (path) {
      case TaskRoute.Run: {
        if (routing?.paused?.()) return fail(AgentError.Busy, 409);
        const { runId, completion } = scheduler.startRunNow(task.id);
        void completion.catch(error => console.error('[WebTasks] Manual task failed', error));
        return Response.json({ ok: true, runId });
      }
      case TaskRoute.Delete:
        return Response.json({ ok: scheduler.deleteTask(task.id) });
      case TaskRoute.Update:
      case TaskRoute.Enabled: {
        if (path === TaskRoute.Enabled && typeof body.enabled !== 'boolean') return fail(AgentError.InvalidInput);
        const changes = path === TaskRoute.Enabled ? { enabled: body.enabled } : body.input;
        if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return fail(AgentError.InvalidInput);
        const input = prepare({ ...task, ...changes });
        if (!input) return fail(AgentError.InvalidInput);
        return Response.json({ task: present(scheduler.updateTask(task.id, input)!) });
      }
      default:
        return fail(AgentError.InvalidInput, 404);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    scheduler.stop();
    // The executor must finish recording the aborted run before SQLite closes.
    while (scheduler.hasRunningTasks()) await setImmediate();
    db.close();
  }
  async function handle(request: Request) {
    try { return await dispatch(request); }
    catch (error) {
      if (error instanceof Error && Object.values<string>(TaskError).includes(error.message)) return fail(error.message);
      throw error;
    }
  }
  function report() {
    const since = new Date(Date.now() - 86400000).toISOString();
    const totals = db.prepare(`SELECT count(*) FILTER (WHERE status=?) AS done,
      count(*) FILTER (WHERE status=?) AS failed, count(*) FILTER (WHERE status=?) AS cancelled
      FROM lobster_scheduled_task_runs WHERE started_at>=?`)
      .get(TaskStatus.Success, TaskStatus.Error, TaskStatus.Stopped, since) as { done: number; failed: number; cancelled: number };
    const recent = db.prepare(`SELECT id,status,started_at FROM lobster_scheduled_task_runs
      ORDER BY started_at DESC LIMIT 10`).all() as { id: string; status: string; started_at: string }[];
    return { ...totals, recent: recent.map(({ id, status, started_at }) =>
      ({ id, status, started: Date.parse(started_at), scheduled: 1, failure: null as string | null })) };
  }
  return Object.assign(handle, { close, scheduler, report });
}
