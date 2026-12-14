import { afterEach, expect, test, vi } from 'vitest';

import { DeliveryMode, PayloadKind, ScheduleKind, SessionTarget, WakeMode } from '../../scheduledTask/constants';
import type { ScheduledTask, ScheduledTaskInput } from '../../scheduledTask/types';
import { AgentId } from '../../shared/agent/constants';
import { RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { PlatformRegistry } from '../../shared/platform';
import { AgentRole, AgentRoute } from '../../web/agent/constants';
import { IM_ROUTE, ImMethod } from '../../web/im/constants';
import { TaskRoute } from '../../web/tasks/constants';
import { MAX_TIMEOUT_SECONDS } from '../../web/tasks/options';
import { AGENT_HEADER } from '../../web/workspaces/constants';
import { bindAgent } from './api';
import { im } from './im';
import { scheduledTasks } from './scheduledTasks';
import { taskExecution, validateExecution, withTaskExecution } from './TaskExecution';

const agentId = 'reports';
const cwd = '/Users/demo/Reports';
const webhook = 'https://hooks.example.test/report';
const input: ScheduledTaskInput = {
  name: 'Daily', description: '', agentId, enabled: true,
  schedule: { kind: ScheduleKind.Cron, expr: '0 9 * * *' },
  sessionTarget: SessionTarget.Isolated, wakeMode: WakeMode.Now,
  payload: { kind: PayloadKind.AgentTurn, message: 'Write a report', model: 'openai/vendor/model' },
};
const task: ScheduledTask = {
  ...input, id: 'task-1', delivery: { mode: DeliveryMode.Webhook, to: webhook },
  payload: { ...input.payload, kind: PayloadKind.AgentTurn, message: 'Write a report', workingDirectory: cwd, timeoutSeconds: 30 },
  sessionKey: null, agentId, createdAt: '', updatedAt: '',
  state: {
    nextRunAtMs: null, lastRunAtMs: null, lastStatus: null, lastError: null,
    lastDurationMs: null, runningAtMs: null, consecutiveErrors: 0,
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  bindAgent(() => AgentId.Main);
});

test('web schedule settings preserve model paths and support clearing saved defaults', () => {
  const fields = taskExecution(task);
  expect(fields).toEqual({ directory: cwd, timeout: '30', webhook });
  expect(validateExecution(fields)).toEqual({});
  expect(withTaskExecution(input, fields)).toMatchObject({
    payload: task.payload, delivery: task.delivery, agentId,
  });
  expect(withTaskExecution(input, taskExecution())).toMatchObject({
    payload: { workingDirectory: '', timeoutSeconds: 0 }, delivery: { mode: DeliveryMode.None },
  });
});

test('rejects invalid timeouts and non-HTTP webhook destinations before saving', () => {
  for (const timeout of ['-1', '2.5', String(MAX_TIMEOUT_SECONDS + 1)]) {
    expect(validateExecution({ ...taskExecution(), timeout }).timeout).toBeTruthy();
  }
  for (const url of ['file:///tmp/report', 'https://name:secret@example.test/', 'wrong']) {
    expect(validateExecution({ ...taskExecution(), webhook: url }).webhook).toBeTruthy();
  }
  expect(validateExecution({ ...taskExecution(), webhook: 'http://localhost:9999/', timeout: '0' })).toEqual({});
});

test('editing a schedule keeps the stored directory when the active chat uses another folder', async () => {
  bindAgent(() => agentId, () => ({ agentId, cwd: '/different/project' }));
  vi.stubGlobal('fetch', async () => Response.json({ tasks: [task] }));
  expect((await scheduledTasks.get(task.id)).task).toMatchObject({ payload: { workingDirectory: cwd } });
});

test('two runs sharing a session request their own messages and retain the owning agent', async () => {
  bindAgent(() => agentId);
  const sessionId = 'job-session';
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    expect(new Headers(init.headers).get(AGENT_HEADER)).toBe(agentId);
    if (path === TaskRoute.Session) return Response.json({ sessionId });
    const url = new URL(path, 'http://localhost');
    expect(url.pathname).toBe(AgentRoute.Session(sessionId));
    const run = url.searchParams.get('runId')!;
    requested.push(run);
    return Response.json({
      id: sessionId, title: task.name, cwd, scheduledTaskId: task.id, updatedAt: 1,
      messages: [{ role: AgentRole.Assistant, content: run }],
    });
  });
  for (const ref of [{ sessionId, runId: 'run-1' }, { runId: 'run-2' }]) {
    const result = await scheduledTasks.resolveSession(ref);
    expect(result.session).toMatchObject({ agentId, scheduledTaskId: task.id, messages: [{ content: ref.runId }] });
  }
  expect(requested).toEqual(['run-1', 'run-2']);
});

test('the selected bot and conversation take precedence over a previous webhook URL', () => {
  const delivery = {
    mode: DeliveryMode.Announce, channel: PlatformRegistry.channelOf(RetainedImPlatform.Feishu),
    accountId: 'bot-1', to: 'oc_AbC',
  };
  const saved = withTaskExecution({ ...input, delivery }, taskExecution(task));
  expect(saved.delivery).toEqual(delivery);
  expect(taskExecution({ ...task, delivery }).webhook).toBe('');
});

test('uses the IM bridge for bot setup and lists conversations for the selected instance', async () => {
  const requests: unknown[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    expect(path).toBe(IM_ROUTE);
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ success: true });
  });
  const channel = PlatformRegistry.channelOf(RetainedImPlatform.Feishu);
  await im.addFeishuInstance('Example');
  await scheduledTasks.listChannels();
  await scheduledTasks.listChannelConversations!(channel, 'instance', 'filter');
  expect(requests).toEqual([
    { method: ImMethod.AddFeishuInstance, args: ['Example'] },
    { method: ImMethod.ListChannels, args: [] },
    { method: ImMethod.ListChannelConversations, args: [channel, 'instance', 'filter'] },
  ]);
});
