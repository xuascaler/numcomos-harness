import { AgentId } from '@shared/agent/constants';

import { Action, isActive, Observe, onceSchedule, Route, type Run, State, type Task } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import { DeliveryMode, PayloadKind, ScheduleKind, SessionTarget, TaskStatus, WakeMode } from '../../scheduledTask/constants';
import type { RunFilter, ScheduledTask, ScheduledTaskInput } from '../../scheduledTask/types';
import { TaskError, TaskRoute } from '../../web/tasks/constants';

const iso = (value: number) => new Date(value).toISOString();
const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) });
const status = (state: Task['status']) => isActive(state) ? TaskStatus.Running : state === State.done ? TaskStatus.Success
  : state === State.cancelled ? TaskStatus.Stopped : state === State.archived ? TaskStatus.Skipped : TaskStatus.Error;
const error = (state: Task['status']) => state === State.review ? TaskError.Interrupted
  : state === State.failed ? TaskError.Failed : null;

export function scheduledTask(task: Task): ScheduledTask {
  const enabled = task.enabled !== 0;
  return {
    id: task.id, name: task.name || task.prompt.slice(0, 48), description: '', enabled,
    schedule: task.schedule === onceSchedule ? { kind: ScheduleKind.At, at: iso(task.due) }
      : { kind: ScheduleKind.Cron, expr: task.schedule, tz: task.zone },
    payload: { kind: PayloadKind.AgentTurn, message: task.prompt },
    delivery: { mode: DeliveryMode.None }, sessionTarget: SessionTarget.Isolated, wakeMode: WakeMode.Now,
    agentId: AgentId.Main, sessionKey: null, createdAt: iso(task.created ?? task.due), updatedAt: iso(task.updated ?? task.due),
    state: { nextRunAtMs: enabled ? task.due : null, lastRunAtMs: task.started ?? null,
      lastStatus: task.status === State.waiting ? null : status(task.status), lastError: error(task.status),
      lastDurationMs: task.finished && task.started ? task.finished - task.started : null,
      runningAtMs: isActive(task.status) ? task.started ?? null : null, consecutiveErrors: error(task.status) ? 1 : 0 },
  };
}

type Data = Partial<ScheduledTaskInput> & { id?: string; input?: ScheduledTaskInput; taskId?: string;
  sessionId?: string; enabled?: boolean; offset?: number; limit?: number; filter?: RunFilter };
async function history(host: EnterpriseHost, data: Data) {
  const { taskId, offset = 0, limit = 30, filter } = data;
  const params = new URLSearchParams({ offset: String(offset), limit: String(Math.min(500, limit)) });
  if (taskId) params.set('taskId', taskId);
  if (filter?.startDate) params.set('from', String(new Date(filter.startDate + 'T00:00:00').getTime()));
  if (filter?.endDate) {
    const end = new Date(filter.endDate + 'T00:00:00');
    params.set('until', String(end.setDate(end.getDate() + 1)));
  }
  if (filter?.status) {
    for (const state of Object.values(State)) if (status(state) === filter.status) params.append('state', state);
  }
  const result: { count: number; rows: (Run & { name: string })[] } =
    await (await host.request(Route.taskHistory + '?' + params)).json();
  return Response.json({ count: result.count, runs: result.rows.map(row => ({
    id: row.id, taskId: row.taskId, taskName: row.name, status: status(row.status), error: error(row.status),
    startedAt: iso(row.started), finishedAt: row.finished ? iso(row.finished) : null,
    durationMs: row.finished ? row.finished - row.started : null, sessionKey: null,
    sessionId: row.deleted || row.status !== State.done ? null : row.session,
  })) });
}

export async function enterpriseTasks(host: EnterpriseHost, path: string, data: Data, init: RequestInit) {
  const invalid = () => Response.json({ code: TaskError.Failed }, { status: 400 });
  if (!host.agent) return path === TaskRoute.List ? Response.json({ tasks: [] }) : invalid();
  const list = async (poll = false): Promise<Task[]> => {
    const res = await host.request(Route.tasks, poll ? { headers: { [Observe.request]: Observe.enabled } } : undefined);
    if (res.headers.has(Observe.sample)) throw new Error(TaskError.Interrupted);
    return res.json();
  };
  if (path === TaskRoute.List) {
    const poll = new Headers(init.headers).has(Observe.request);
    return Response.json({ tasks: (await list(poll)).map(scheduledTask) });
  }
  if (path === TaskRoute.Runs) return history(host, data);
  if (path === TaskRoute.Session) return Response.json({ sessionId: data.sessionId, agentId: AgentId.Main });
  if (path !== TaskRoute.Create && !/^[a-f0-9-]{36}$/.test(data.id ?? '')) return invalid();
  let id = data.id;
  switch (path) {
    case TaskRoute.Create:
    case TaskRoute.Update: {
      const input = path === TaskRoute.Create ? data : data.input;
      const schedule = input?.schedule;
      if (!schedule || schedule.kind === ScheduleKind.Every || input?.payload?.kind !== PayloadKind.AgentTurn ||
          (input.delivery && input.delivery.mode !== DeliveryMode.None)) return invalid();
      const result = await host.request(Route.tasks, post({
        ...(path === TaskRoute.Update ? { id } : { enabled: input.enabled }),
        name: input.name, prompt: input.payload.message,
        zone: (schedule.kind === ScheduleKind.Cron && schedule.tz) || Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(schedule.kind === ScheduleKind.At ? { schedule: onceSchedule, at: Date.parse(schedule.at) } : { schedule: schedule.expr }),
      }));
      id = (await result.json()).id;
      break;
    }
    case TaskRoute.Enabled:
      await host.request(Route.tasks, post({ id, enabled: data.enabled }));
      break;
    case TaskRoute.Delete:
      await host.request(Route.tasks, { ...post({ id }), method: 'DELETE' });
      return Response.json({ ok: true });
    case TaskRoute.Run:
      await host.request(Route.tasks + '/' + id + '/runs', { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() } });
      break;
    case TaskRoute.Stop: {
      const row = (await list()).find(t => t.id === id);
      if (!row?.latest || !isActive(row.status)) return invalid();
      await host.request(Route.runs + '/' + row.latest + '/' + Action.cancel, { method: 'POST' });
      break;
    }
    default: return invalid();
  }
  const task = (await list()).find(t => t.id === id);
  return Response.json({ ok: !!task, task: task && scheduledTask(task) });
}
