import { Observe } from '../../../apps/web/contract';
import type {
  ScheduledTask, ScheduledTaskRunEvent, ScheduledTaskRunWithName, ScheduledTaskStatusEvent,
} from '../../scheduledTask/types';
import { ALL_TASKS_HEADER, TaskError, TaskRoute } from '../../web/tasks/constants';
import { apiJson, getAgentId, postJson } from './api';
import { getScheduledSession } from './coworkBridge';
import { enterprise } from './enterpriseHost';
import { errorMessage, t } from './files';
import { channelOptions } from './im';

function taskRequest<T>(path: string, init: RequestInit = {}, id = getAgentId()) {
  const headers = new Headers(init.headers);
  headers.set(ALL_TASKS_HEADER, '1');
  return apiJson<T>(path, { ...init, headers }, id);
}

type TaskList = { tasks: ScheduledTask[] };
type Runs = { runs: ScheduledTaskRunWithName[]; count?: number };
const statusListeners = new Set<(event: ScheduledTaskStatusEvent) => void>();
const runListeners = new Set<(event: ScheduledTaskRunEvent) => void>();
const refreshListeners = new Set<() => void>();
let owner = '';
let last = new Map<string, string>();
let timer: ReturnType<typeof setInterval> | undefined;
let checking = false;
const POLL_MS = 3_000;

function presentError(error: string | null) {
  switch (error) {
    case TaskError.Directory: return t('webDirectoryInvalid');
    case TaskError.Webhook: return t('webTaskWebhookInvalid');
    case TaskError.Channel: return t('webImUnavailable');
    case TaskError.Timeout: return t('webTaskTimeoutInvalid');
    case TaskError.Failed: return t('scheduledTasksRunFailed');
    case TaskError.Missed: return t('scheduledTasksStatusSkipped');
    case TaskError.Interrupted: return t('scheduledTasksStatusStopped');
    default: return error ? errorMessage(new Error(error)) : null;
  }
}

function present(task: ScheduledTask): ScheduledTask {
  return {
    ...task,
    state: { ...task.state, lastError: presentError(task.state.lastError) },
  };
}

async function load(id = getAgentId(), poll = false) {
  const { tasks } = await taskRequest<TaskList>(TaskRoute.List,
    poll && enterprise ? { headers: { [Observe.request]: Observe.enabled } } : {}, id);
  return id === getAgentId() ? tasks.map(present) : [];
}

async function refresh() {
  if (checking || document.hidden) return;
  checking = true;
  try {
    const id = getAgentId();
    const tasks = await load(id, true);
    if (id !== getAgentId()) return;
    const next = new Map(tasks.map(task => [task.id, JSON.stringify(task)]));
    const switched = owner !== id;
    const changed = tasks.filter(task => next.get(task.id) !== last.get(task.id));
    const removed = [...last.keys()].some(key => !next.has(key));
    owner = id;
    last = next;
    if (switched || removed || changed.length) for (const listener of refreshListeners) listener();
    if (switched) return;
    for (const task of changed) {
      for (const listener of statusListeners) listener({ taskId: task.id, state: task.state, enabled: task.enabled });
      const { runs: history } = await runs({ taskId: task.id, limit: 1 }, id);
      if (id !== getAgentId()) return;
      if (history.length) for (const listener of runListeners) listener({ run: { ...history[0], taskName: task.name } });
    }
  } catch {
    // Background refresh can retry when the local service comes back.
  } finally {
    checking = false;
  }
}

function subscribe<T>(listeners: Set<T>, listener: T) {
  listeners.add(listener);
  timer ??= setInterval(refresh, POLL_MS);
  return () => {
    listeners.delete(listener);
    if (refreshListeners.size + runListeners.size + statusListeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
      last.clear();
      owner = '';
    }
  };
}

async function mutation(path: string, payload: object) {
  try {
    const result = await taskRequest<{ ok?: boolean; task?: ScheduledTask }>(path, postJson(payload));
    void refresh();
    return { success: result.ok !== false, task: result.task && present(result.task) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? presentError(error.message) ?? t('webFailed') : errorMessage(error) };
  }
}

async function runs(payload: object, agentId = getAgentId()) {
  const { runs: history, count } = await taskRequest<Runs>(TaskRoute.Runs, postJson(payload), agentId);
  if (getAgentId() !== agentId) return { success: true, runs: [], count: 0 };
  return { success: true, count, runs: history.map(run => ({ ...run, error: presentError(run.error) })) };
}

export const scheduledTasks: Window['electron']['scheduledTasks'] = {
  list: async () => ({ success: true, tasks: await load() }),
  get: async id => {
    const task = (await load()).find(entry => entry.id === id);
    return { success: !!task, task };
  },
  create: input => mutation(TaskRoute.Create, input),
  update: (id, input) => mutation(TaskRoute.Update, { id, input }),
  toggle: (id, enabled) => mutation(TaskRoute.Enabled, { id, enabled }),
  runManually: id => mutation(TaskRoute.Run, { id }),
  delete: id => mutation(TaskRoute.Delete, { id }),
  stop: id => mutation(TaskRoute.Stop, { id }),
  listRuns: (taskId, limit, offset, filter) => runs({ taskId, limit, offset, filter }),
  listAllRuns: (limit, offset, filter) => runs({ limit, offset, filter }),
  countRuns: async taskId => ({ success: true, count: (await runs({ taskId, limit: 1 })).count }),
  resolveSession: async input => {
    const agentId = getAgentId();
    const ref = typeof input === 'string' ? { sessionId: input } : input;
    const row = await taskRequest<{ sessionId: string | null; agentId?: string }>(TaskRoute.Session, postJson(ref), agentId);
    if (!row.sessionId || agentId !== getAgentId()) return { success: false, session: null };
    return getScheduledSession(row.sessionId, ref.runId || '', row.agentId || agentId);
  },
  ...channelOptions,
  listChannels: () => enterprise ? Promise.resolve({ success: true, channels: [] }) : channelOptions.listChannels(),
  resendWeixinReport: (taskId, runId) => taskRequest(TaskRoute.ResendWeixinReport, postJson({ taskId, runId })),
  onStatusUpdate: cb => subscribe(statusListeners, cb),
  onRunUpdate: cb => subscribe(runListeners, cb),
  onRefresh: cb => subscribe(refreshListeners, cb),
};
