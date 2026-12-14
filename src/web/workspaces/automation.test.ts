import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { BUILTIN_SCHEDULE_TOOL_NAME, LobsterScheduleAction } from '../../main/libs/dsh/dshHostBridgeWiring';
import { ScheduleKind, TaskStatus } from '../../scheduledTask/constants';
import { SubagentToolName } from '../../shared/cowork/subagent';
import { AgentEvent, AgentRoute, SubagentAction } from '../agent/constants';
import { TaskRoute } from '../tasks/constants';
import { createWorkspaces } from './api';
import { WORKSPACES_ROUTE } from './constants';

// The schedule is created disabled. Only this test's explicit run can execute it.
test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('chat creates a task and the native scheduler runs a command and delegates in its project', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lobster-web-scheduled-')));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const model = 'fixture';
  const job = 'Scheduled document review';
  let target = '';
  let created = false;
  let launched = false;
  let background = false;
  let wrote = false;
  let ran = false;
  const trace: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    const history = JSON.stringify(payload.messages);
    trace.push(JSON.stringify(payload.messages.at(-1)).slice(-650));
    const child = history.includes('REVIEW-PERSONA');
    let call: { name: string; args: object } | undefined;
    if (!created) {
      created = true;
      call = { name: BUILTIN_SCHEDULE_TOOL_NAME, args: {
        action: LobsterScheduleAction.Create, name: 'Review', prompt: job, enabled: false,
        scheduleKind: ScheduleKind.Every, everyMinutes: 60,
      } };
    } else if (child && !wrote) {
      wrote = true;
      call = { name: 'write', args: { file_path: 'review.txt', content: 'CHILD-WRITE' } };
    } else if (background && !child && history.includes(job) && !ran) {
      ran = true;
      call = { name: 'bash', args: { description: 'Write test marker', command: 'printf SCHEDULED-COMMAND > command.txt' } };
    } else if (ran && !launched) {
      launched = true;
      call = { name: SubagentToolName.DshSpawn, args: {
        agent_id: target, description: 'Review', prompt: 'Write review.txt in your working directory.',
      } };
    }
    const delta = call ? { role: 'assistant', tool_calls: [{ id: 'call_' + call.name, type: 'function', index: 0,
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: child ? 'Review complete' : 'Finished' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ index: 0, delta, finish_reason: null as string | null }, { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture');
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('OPENAI_MODEL', model);
  vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
  const api = createWorkspaces(join(home, 'app'));
  const request = (url: string, data?: object) => api(new Request('http://localhost' + url, data
    ? { method: 'POST', body: JSON.stringify(data) } : {}));
  try {
    const specialist = await request(WORKSPACES_ROUTE, { name: 'Reviewer', description: 'Reviews', systemPrompt: 'REVIEW-PERSONA' });
    target = (await specialist.json()).agent.id;
    const chat = await request(AgentRoute.Chat, { message: 'Create a disabled hourly scheduled review.', cwd });
    const reader = chat.body!.getReader();
    let id = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const event = JSON.parse(new TextDecoder().decode(value));
      if (event.type === AgentEvent.Session) id = event.id;
      if (event.type === AgentEvent.Error) throw new Error(event.error);
      if (event.type === AgentEvent.Approval) {
        expect(event.tool).toBe(BUILTIN_SCHEDULE_TOOL_NAME);
        expect((await request(AgentRoute.Approval(id), { id: event.id, allow: true })).ok).toBe(true);
      }
    }
    const { tasks } = await (await request(TaskRoute.List)).json();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ enabled: false, payload: { message: job, workingDirectory: cwd } });
    background = true;
    const run = await (await request(TaskRoute.Run, { id: tasks[0].id })).json();
    expect(run.ok).toBe(true);
    const completed = await vi.waitFor(async () => {
      const { runs } = await (await request(TaskRoute.Runs, { taskId: tasks[0].id })).json();
      expect(runs[0]?.id).toBe(run.runId);
      expect(runs[0].status).not.toBe(TaskStatus.Running);
      return runs[0];
    }, { timeout: 35_000, interval: 100 });
    expect(completed).toMatchObject({ status: TaskStatus.Success, summary: 'Finished' });
    expect(ran, trace.join('\n')).toBe(true);
    expect(() => readFileSync(join(cwd, 'command.txt'), 'utf8'), trace.join('\n')).not.toThrow();
    expect(readFileSync(join(cwd, 'command.txt'), 'utf8')).toBe('SCHEDULED-COMMAND');
    expect(readFileSync(join(cwd, 'review.txt'), 'utf8')).toBe('CHILD-WRITE');
    const children = await request(AgentRoute.Subagents, { action: SubagentAction.List, parentSessionId: completed.sessionId });
    expect((await children.json()).runs[0]).toMatchObject({ agentId: target, status: 'done' });
  } finally {
    await api.close();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
