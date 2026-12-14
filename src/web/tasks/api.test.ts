import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { LobsterSchedulerExecutor, LobsterSchedulerRunResult } from '../../main/scheduledTask/lobsterScheduler';
import { DeliveryMode, PayloadKind, ScheduleKind, TaskStatus } from '../../scheduledTask/constants';
import { RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { WeixinPlugin } from '../../shared/im/weixin';
import { PlatformRegistry } from '../../shared/platform';
import { AgentError } from '../agent/constants';
import { createTaskApi } from './api';
import { type Task, TaskError, type TaskInput, TaskRoute, TaskSchedule } from './constants';
import { nextRun } from './schedule';

const input: TaskInput = {
  title: 'Daily plan', prompt: 'Plan the day', time: '09:00', date: '2026-12-14', schedule: TaskSchedule.Once,
};
const now = new Date(2026, 11, 14, 8, 59, 55).getTime();
const due = now + 5000;
let directory: string;
let api: ReturnType<typeof createTaskApi>;
const agent = vi.fn<LobsterSchedulerExecutor>(async () => ({ sessionId: 'result-1' }));
function holdRun(cancelled = vi.fn()) {
  agent.mockImplementationOnce(async (_, signal) => new Promise<LobsterSchedulerRunResult>(resolve => {
    signal.addEventListener('abort', () => {
      cancelled();
      resolve({ stopped: true, sessionId: 'result-1' });
    }, { once: true });
  }));
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lobster-tasks-'));
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(now);
  api = createTaskApi(directory, agent);
});

afterEach(async () => {
  await api.close();
  agent.mockClear();
  vi.useRealTimers();
  await fs.rm(directory, { recursive: true, force: true });
});

function request(route: string, data?: object) {
  return api(new Request('http://localhost' + route, data ? {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  } : undefined));
}

async function create(data = input): Promise<Task> {
  const response = await request(TaskRoute.Create, data);
  expect(response.ok).toBe(true);
  return (await response.json()).task;
}

async function list(): Promise<Task[]> {
  return (await (await request(TaskRoute.List)).json()).tasks;
}

test('daily and weekly plans use wall-clock dates across calendar boundaries', () => {
  const lastDay = new Date(2026, 11, 31, 9, 0);
  const daily = { ...input, schedule: TaskSchedule.Daily };
  expect(nextRun(daily, lastDay.getTime())).toEqual(new Date(2027, 0, 1, 9, 0).getTime());
  const weekly = { ...input, schedule: TaskSchedule.Weekly, weekday: lastDay.getDay() };
  expect(nextRun(weekly, lastDay.getTime() - 1)).toBe(lastDay.getTime());
  expect(nextRun(weekly, lastDay.getTime())).toBe(new Date(2027, 0, 7, 9, 0).getTime());
});

test('a scheduled run records the session and never replays a completed slot after restart', async () => {
  const task = await create();
  expect(task.nextRunAt).toBe(due);
  await vi.advanceTimersByTimeAsync(5000);
  expect(agent).toHaveBeenCalledTimes(1);
  expect(agent.mock.calls[0][0].payload).toMatchObject({ kind: PayloadKind.AgentTurn, message: input.prompt });
  expect(await list()).toMatchObject([{
    running: false, enabled: false, nextRunAt: null, lastRunAt: due, lastSessionId: 'result-1', lastError: null,
  }]);
  await api.close();
  api = createTaskApi(directory, agent);
  await vi.advanceTimersByTimeAsync(5000);
  expect(agent).toHaveBeenCalledTimes(1);
  expect((await request(TaskRoute.Enabled, { id: task.id, enabled: true })).status).toBe(400);
});

test('pause, resume and deletion persist across restarts and skip disabled occurrences', async () => {
  const { id } = await create({ ...input, schedule: TaskSchedule.Daily });
  const pause = await request(TaskRoute.Enabled, { id, enabled: false });
  expect((await pause.json()).task).toMatchObject({ enabled: false, nextRunAt: null });
  await api.close();
  api = createTaskApi(directory, agent);
  await vi.advanceTimersByTimeAsync(5000);
  expect(agent).not.toHaveBeenCalled();
  const resume = await request(TaskRoute.Enabled, { id, enabled: true });
  expect((await resume.json()).task.nextRunAt).toBe(new Date(2026, 11, 15, 9).getTime());
  expect((await request(TaskRoute.Delete, { id })).ok).toBe(true);
  await api.close();
  api = createTaskApi(directory, agent);
  expect(await list()).toEqual([]);
});

test('missed one-offs expire and missed daily plans advance without a burst of catch-up requests', async () => {
  await create();
  await create({ ...input, schedule: TaskSchedule.Daily });
  await api.close();
  vi.setSystemTime(new Date(2026, 11, 20, 10));
  api = createTaskApi(directory, agent);
  expect(await list()).toMatchObject([
    { enabled: false, lastError: TaskError.Missed, nextRunAt: null },
    { enabled: true, lastError: TaskError.Missed, nextRunAt: new Date(2026, 11, 21, 9).getTime() },
  ]);
  expect(agent).not.toHaveBeenCalled();
});

test('retains native task errors with and without a created conversation', async () => {
  agent.mockResolvedValueOnce({ error: AgentError.NotConfigured });
  agent.mockResolvedValueOnce({ sessionId: 'result-1', error: TaskError.Failed });
  await create();
  await create();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await list()).toMatchObject([
    { lastSessionId: null, lastError: AgentError.NotConfigured },
    { lastSessionId: 'result-1', lastError: TaskError.Failed },
  ]);
});

test('shutdown aborts an in-flight response and persists the interrupted run without resending', async () => {
  const cancelled = vi.fn();
  holdRun(cancelled);
  const { id } = await create();
  await vi.advanceTimersByTimeAsync(5000);
  expect((await list())[0]).toMatchObject({ running: true });
  expect((await request(TaskRoute.Delete, { id })).status).toBe(409);
  await api.close();
  expect(cancelled).toHaveBeenCalled();
  api = createTaskApi(directory, agent);
  await vi.advanceTimersByTimeAsync(5000);
  expect((await list())[0]).toMatchObject({ enabled: false, running: false, lastError: TaskError.Interrupted });
  expect(agent).toHaveBeenCalledTimes(1);
});

test('rejects past dates, nonexistent dates, invalid weekdays and privileged context', async () => {
  for (const extra of [
    { date: '2026-12-13' }, { date: '2027-02-29' }, { time: '25:00' }, { title: '  ' },
    { schedule: TaskSchedule.Weekly, weekday: 7 }, { filePath: 'report.docx' }, { sessionId: 'other' },
  ]) {
    expect((await request(TaskRoute.Create, { ...input, ...extra })).status).toBe(400);
  }
  expect(await list()).toEqual([]);
});

test('two local listeners sharing one database claim a due slot only once and keep its result after a missed slot', async () => {
  await create({ ...input, schedule: TaskSchedule.Daily });
  const second = createTaskApi(directory, agent);
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(agent).toHaveBeenCalledTimes(1);
  } finally {
    await second.close();
    await api.close();
  }
  vi.setSystemTime(new Date(2026, 11, 15, 10));
  api = createTaskApi(directory, agent);
  expect((await list())[0]).toMatchObject({
    lastRunAt: due, lastSessionId: 'result-1', lastError: TaskError.Missed,
    nextRunAt: new Date(2026, 11, 16, 9).getTime(),
  });
});

test('validates task directories, deadlines and Webhook targets before saving', async () => {
  await api.close();
  const cwd = path.join(directory, 'reports');
  api = createTaskApi(directory, agent, undefined, value => {
    if (value !== cwd) throw new Error('Missing');
    return value;
  });
  const payload = { kind: PayloadKind.AgentTurn, message: 'Report', workingDirectory: cwd, timeoutSeconds: 35 };
  const native = {
    name: 'Run', schedule: { kind: ScheduleKind.Every, everyMs: 60_000 }, payload,
    delivery: { mode: DeliveryMode.Webhook, to: 'http://127.0.0.1:8099/fixture' },
  };
  const { task } = await (await request(TaskRoute.Create, native)).json();
  expect(task).toMatchObject(native);
  for (const change of [
    { payload: { ...payload, workingDirectory: '/missing' } },
    { payload: { ...payload, timeoutSeconds: -5 } },
    { delivery: { mode: DeliveryMode.Webhook, to: 'file:///tmp' } },
  ]) {
    expect((await request(TaskRoute.Update, { id: task.id, input: change })).status).toBe(400);
  }
  await request(TaskRoute.Run, { id: task.id });
  expect(agent.mock.calls[0][0]).toMatchObject(native);
  await vi.advanceTimersByTimeAsync(1);
  const clear = await request(TaskRoute.Update, { id: task.id, input: {
    payload: { ...payload, workingDirectory: '', timeoutSeconds: 0 }, delivery: { mode: DeliveryMode.None },
  } });
  expect((await clear.json()).task).toMatchObject({
    payload: { workingDirectory: '', timeoutSeconds: 0 }, delivery: { mode: DeliveryMode.None },
  });
});

test('desktop schedules round-trip, execute manually through DSH, and expose filtered history', async () => {
  const native = {
    name: 'Research', description: 'Weekly', enabled: true,
    schedule: { kind: ScheduleKind.Cron, expr: '30 11 * * 1,3,5' },
    payload: { kind: PayloadKind.AgentTurn, message: 'Analyze', model: 'openai/vendor/model' },
  };
  const { task } = await (await request(TaskRoute.Create, native)).json();
  expect(task).toMatchObject(native);
  const { id } = task;
  const changed = await request(TaskRoute.Update, { id, input: { name: 'Updated', enabled: false } });
  expect((await changed.json()).task).toMatchObject({ name: 'Updated', enabled: false });
  const { runId } = await (await request(TaskRoute.Run, { id })).json();
  await vi.advanceTimersByTimeAsync(1);
  expect(agent.mock.calls[0][0].payload).toMatchObject(native.payload);
  const { runs, count } = await (await request(TaskRoute.Runs, { taskId: id })).json();
  expect(count).toBe(1);
  expect(runs).toMatchObject([{ id: runId, status: TaskStatus.Success, sessionId: 'result-1' }]);
  const { sessionId } = await (await request(TaskRoute.Session, { runId })).json();
  expect(sessionId).toBe('result-1');
  expect((await (await request(TaskRoute.Runs, { filter: { status: TaskStatus.Error } })).json()).runs).toEqual([]);
  expect((await (await request(TaskRoute.Runs, {})).json()).runs[0].taskName).toBe('Updated');
  for (const extra of [{ agentId: 'other' }, { delivery: { mode: DeliveryMode.Announce } }, { sessionKey: 'other' }]) {
    expect((await request(TaskRoute.Create, { ...native, ...extra })).status).toBe(400);
  }
});

test('manual stop aborts an active session and preserves its history', async () => {
  const { id } = await create();
  holdRun();
  await request(TaskRoute.Run, { id });
  await vi.advanceTimersByTimeAsync(1);
  expect((await request(TaskRoute.Stop, { id })).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect((await (await request(TaskRoute.Runs, { taskId: id })).json()).runs)
    .toMatchObject([{ status: TaskStatus.Stopped, sessionId: 'result-1' }]);
  expect((await list())[0]).toMatchObject({ enabled: true, running: false, nextRunAt: due });
});

test('preserves bot instance, destination and mentions while changing delivery mode', async () => {
  const { id } = await create();
  const channel = PlatformRegistry.channelOf(RetainedImPlatform.Popo);
  const delivery = { mode: DeliveryMode.Announce, channel, accountId: 'bot-2', to: '112233', popoAtUids: ['123'] };
  const update = (target: object) => request(TaskRoute.Update, { id, input: { delivery: target } });
  expect((await (await update(delivery)).json()).task.delivery).toEqual(delivery);
  for (const invalid of [{ channel: 'unrecognized' }, { to: ' ' }, { to: {} }, { accountId: 7 }, { popoAtUids: ['@all'] }]) {
    expect((await update({ ...delivery, ...invalid })).status).toBe(400);
  }
  const hook = { mode: DeliveryMode.Webhook, to: 'https://hooks.example.test/receive' };
  expect((await (await update(hook)).json()).task.delivery).toEqual(hook);
});

test('Weixin resend looks up the saved run and cannot redirect or repeat a report', async () => {
  await api.close();
  const sendProactiveMessage = vi.fn(async () => ({ messageId: 'accepted' }));
  api = createTaskApi(directory, agent, undefined, undefined, () => ({
    channelsBundleDir: directory, channelsBridge: { sendProactiveMessage },
  }));
  const { id } = await create();
  const delivery = { mode: DeliveryMode.Announce, channel: WeixinPlugin.Id, to: 'original', accountId: 'bound' };
  expect((await request(TaskRoute.Update, { id, input: { delivery } })).ok).toBe(true);
  agent.mockResolvedValueOnce({ summary: 'original report' });
  const { runId } = await (await request(TaskRoute.Run, { id })).json();
  await vi.advanceTimersByTimeAsync(1);
  const resend = async (key: string) => (await request(TaskRoute.ResendWeixinReport, {
    taskId: id, runId: key, to: 'ignored', message: 'ignored',
  })).json();
  expect(await resend('missing')).toMatchObject({ success: false });
  expect(await resend(runId)).toMatchObject({ success: true });
  expect(await resend(runId)).toMatchObject({ success: true });
  expect(sendProactiveMessage).toHaveBeenCalledTimes(1);
  expect(sendProactiveMessage).toHaveBeenCalledWith({
    platform: WeixinPlugin.Id, chatId: delivery.to, instanceId: delivery.accountId, text: 'original report',
  });
  expect(agent).toHaveBeenCalledTimes(1);
});
