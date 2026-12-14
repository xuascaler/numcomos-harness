import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { DshHostManager } from '../../main/libs/dsh/dshHostManager';
import type { DshTypertClient } from '../../main/libs/dsh/dshTypertClient';
import { PayloadKind, TaskStatus } from '../../scheduledTask/constants';
import { AgentId } from '../../shared/agent/constants';
import { CoworkSessionStatusValue, CoworkSubmissionReceiptState, desktopRequestId } from '../../shared/cowork/constants';
import { DshDeliveryOutcome, DshOpsAction, DshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { officeEditorForPath } from '../../shared/office/editors';
import { createAgentApi } from './api';
import { updateConfig } from './config';
import { AgentEngine, AgentError, AgentEvent, AgentRole, AgentRoute } from './constants';
import { scheduledFixture } from './scheduledFixture';
import { Turn } from './turn';

const fakeSecret = 'test-only-model-secret';
const baseUrl = 'https://models.example.test/v1';
const model = 'test';
const content = '回复 📊';
let directory: string;
let api: ReturnType<typeof createAgentApi>;

const request = (path: string, data?: object, method = data ? 'POST' : 'GET') => api(new Request('http://localhost' + path, {
  method, ...(data ? { body: JSON.stringify(data) } : {}),
}));

// Exercise the real Cowork adapter through its typed DSH boundary.
function mockClient() {
  const client = {
    callOps: vi.fn(async (op: string, args?: { preset?: string; sessionId?: string }) => op === DshOpsAction.SetPermissionPreset
      ? { preset: args?.preset, configuredForNextActivation: args?.sessionId }
      : { pluginsReady: { approvalGuard: true, hostTools: true } }),
    createSession: vi.fn(async () => ({ sessionId: 'native-1' })),
    selectModel: vi.fn(async () => ({ selected: {} })),
    promptSession: vi.fn(async () => ({ accepted: true })),
    cancelSession: vi.fn(async () => ({ accepted: true })),
    getSessionProjections: vi.fn(async () => ({})),
    onWaterfall: vi.fn(() => (): void => undefined),
    followSession: vi.fn(async function* () {
      yield { type: 'assistant-stream', frame: { type: 'start' } };
      yield { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', index: 0, text: content } } };
      yield { type: 'assistant-stream', frame: { type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } } };
      yield { type: 'event', event: { type: 'assistant/message', seq: 1, data: {
        message: { role: AgentRole.Assistant, content: [{ type: 'text', text: content }] },
      } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 2, data: {} } };
    }),
  };
  vi.spyOn(DshHostManager.prototype, 'start').mockResolvedValue();
  vi.spyOn(DshHostManager.prototype, 'isReady').mockReturnValue(true);
  vi.spyOn(DshHostManager.prototype, 'getClient').mockReturnValue(client as unknown as DshTypertClient);
  vi.spyOn(DshHostManager.prototype, 'stop').mockResolvedValue();
  return client;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'lobster-web-test-'));
  vi.stubEnv('LOBSTER_AGENT_DATA', directory);
  vi.stubEnv('OPENAI_BASE_URL', baseUrl);
  vi.stubEnv('OPENAI_API_KEY', fakeSecret);
  vi.stubEnv('OPENAI_MODEL', model);
  api = createAgentApi(directory);
});

afterEach(async () => {
  await api.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe('web Cowork agent', () => {
  test('manages memory, preferences and agent persona files without arbitrary path access', async () => {
    const create = await request(AgentRoute.Memory, { text: 'Check quarterly totals' });
    const { entry } = await create.json();
    expect(entry.text).toBe('Check quarterly totals');
    expect((await (await request(AgentRoute.MemoryStats)).json()).stats.total).toBe(1);
    expect((await request(AgentRoute.Memory, { id: entry.id, text: 'Check yearly totals' }, 'PATCH')).ok).toBe(true);
    expect((await (await request(AgentRoute.MemoryRaw)).json()).content).toContain('yearly');
    const { entries } = await (await request(AgentRoute.Memory + '?query=yearly')).json();
    expect(entries).toHaveLength(1);
    const removed = await request(AgentRoute.Memory, { ids: [entries[0].id] }, 'DELETE');
    expect((await removed.json()).deletedCount).toBe(1);
    const persona = AgentRoute.Persona + '?filename=SOUL.md';
    expect((await request(persona, { content: 'Test persona' })).ok).toBe(true);
    expect((await (await request(persona)).json()).content).toBe('Test persona');
    expect((await request(AgentRoute.Persona + '?filename=../chat.sqlite')).status).toBe(400);
    expect((await request(AgentRoute.MemoryEnabled, { enabled: false }, 'PATCH')).ok).toBe(true);
    await api.close();
    api = createAgentApi(directory);
    expect((await (await request(AgentRoute.MemoryEnabled)).json()).enabled).toBe(false);
  });

  test('keeps core skills enabled and persists optional skill settings', async () => {
    const catalog = await (await request(AgentRoute.Skills)).json();
    expect(catalog.skills).toContainEqual(expect.objectContaining({ id: 'docx', enabled: true }));
    expect((await request(AgentRoute.Skills, { id: '../absent', enabled: true })).status).toBe(400);
    expect((await request(AgentRoute.Skills, { id: 'docx', enabled: false })).status).toBe(400);
    expect((await request(AgentRoute.Skills, { id: 'connector-github', enabled: true })).ok).toBe(true);
    await api.close();
    api = createAgentApi(directory);
    expect((await (await request(AgentRoute.Skills)).json()).skills)
      .toContainEqual(expect.objectContaining({ id: 'connector-github', enabled: true }));
  });

  test('shared profile configuration stays in memory and never sends keys to a different endpoint', async () => {
    const config = { baseUrl, model, apiKey: fakeSecret };
    expect(await (await request(AgentRoute.Sessions)).text()).not.toContain(fakeSecret);
    for (const endpoint of ['https://other.example.test', baseUrl + '/changed', 'http://example.org',
      baseUrl + '?', baseUrl + '#', 'https://key@models.example.test/v1']) {
      expect((await request(AgentRoute.Config, { baseUrl: endpoint, model, apiKey: '' })).status).toBe(400);
    }
    const localUrl = 'http://127.0.0.1:1234/v1';
    expect(updateConfig({ baseUrl: localUrl, model }, config).apiKey).toBe('');
    expect((await request(AgentRoute.Config, { baseUrl: localUrl, model: 'local' })).ok).toBe(true);
    const other = createAgentApi(directory, { dataDir: join(directory, 'other'), agentId: 'other' });
    try {
      const info = await other(new Request('http://localhost' + AgentRoute.Sessions));
      expect(await info.json()).toMatchObject({ model: 'local', engine: AgentEngine.Dsh, baseUrl: localUrl });
    } finally { await other.close(); }
    expect(readFileSync(join(directory, 'chat.sqlite')).includes(fakeSecret)).toBe(false);
    await api.close();
    api = createAgentApi(directory);
    expect((await (await request(AgentRoute.Sessions)).json()).model).toBe(model);
  });

  test('keeps explicit session permissions across a restart and rejects invalid presets', async () => {
    mockClient();
    const permissions = async (data: object) => (await request(AgentRoute.Permission, data)).json();
    expect(await permissions({ preset: 'unrecognized' })).toEqual({ ok: false });
    expect(await permissions({ preset: DshPermissionPreset.ReadOnly })).toMatchObject({ ok: true, preset: DshPermissionPreset.ReadOnly });
    const chat = await request(AgentRoute.Chat, { message: 'Read only' });
    const { id } = JSON.parse((await chat.text()).split('\n')[0]);
    expect(await (await request(AgentRoute.Recovery, { id })).json()).toBeNull();
    expect(await permissions({ id })).toMatchObject({ ok: true, preset: DshPermissionPreset.ReadOnly });
    expect(await permissions({ id, preset: DshPermissionPreset.WorkspaceWrite })).toMatchObject({ ok: true });
    await api.close();
    api = createAgentApi(directory);
    expect(await permissions({ id })).toMatchObject({
      ok: true, preset: DshPermissionPreset.WorkspaceWrite, defaultPreset: DshPermissionPreset.ReadOnly,
    });
  });

  test('streams, resumes after restart, pins, renames and deletes a native session', async () => {
    const client = mockClient();
    const response = await request(AgentRoute.Chat, { message: '消息' });
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toEqual({ type: AgentEvent.Done });
    expect(events.some(event => event.type === AgentEvent.Delta && event.text === content)).toBe(true);
    const { id } = events[0];
    expect((await request(AgentRoute.Session(id), { title: 'Review', pinned: true }, 'PATCH')).ok).toBe(true);
    await api.close();
    api = createAgentApi(directory);
    const thread = await (await request(AgentRoute.Session(id))).json();
    expect(thread).toMatchObject({ pinned: true, title: 'Review', status: CoworkSessionStatusValue.Completed });
    expect(thread.messages).toMatchObject([
      { role: AgentRole.User, content: '消息', messageId: expect.any(String) },
      { role: AgentRole.Assistant, content, messageId: expect.any(String) },
    ]);
    expect(await (await request(AgentRoute.Chat, { sessionId: id, message: 'next' })).text()).toContain(content);
    expect(client.createSession).toHaveBeenCalledTimes(1);
    expect(client.promptSession).toHaveBeenCalledTimes(2);
    expect((await request(AgentRoute.Session(id), undefined, 'DELETE')).status).toBe(200);
    expect((await request(AgentRoute.Session(id))).status).toBe(404);
  });

  test('checks native admission, allows only a confirmed unsent retry and never replays an accepted request', async () => {
    const client = mockClient();
    const submissionId = randomUUID();
    const message = 'retry only after pre-dispatch failure';
    vi.mocked(DshHostManager.prototype.start).mockRejectedValueOnce(new Error(fakeSecret));
    const first = await (await request(AgentRoute.Chat, { message, submissionId })).text();
    expect(first).toContain(AgentError.DshUnavailable);
    const sessionId = JSON.parse(first.split('\n')[0]).id;
    const receipt = async () => (await request(AgentRoute.Submission, { submissionId, sessionId })).json();
    expect(await receipt()).toMatchObject({
      state: CoworkSubmissionReceiptState.Stored,
      message: { id: submissionId, metadata: { requestId: desktopRequestId(submissionId), dshDelivery: DshDeliveryOutcome.Unsent } },
    });
    expect(JSON.stringify(await receipt())).not.toMatch(/submissionOwner|webAccepted|llmTrace/);
    expect(await (await request(AgentRoute.Submission, { sessionId, submissionId: randomUUID() })).json())
      .toMatchObject({ state: CoworkSubmissionReceiptState.Missing });
    const retry = { sessionId, message, retryMessageId: submissionId };
    expect((await request(AgentRoute.Chat, { ...retry, message: 'changed' })).status).toBe(409);
    expect(client.promptSession).not.toHaveBeenCalled();
    const events = (await (await request(AgentRoute.Chat, retry)).text()).trim().split('\n').map(line => JSON.parse(line));
    expect(events).toContainEqual({ type: AgentEvent.Accepted, requestId: desktopRequestId(submissionId) });
    expect((await receipt()).state).toBe(CoworkSubmissionReceiptState.Accepted);
    expect((await request(AgentRoute.Chat, retry)).status).toBe(409);
    expect((await request(AgentRoute.Chat, { submissionId, message })).status).toBe(409);
    expect(client.promptSession).toHaveBeenCalledTimes(1);
    expect((await (await request(AgentRoute.Session(sessionId))).json()).messages).toHaveLength(2);
  });

  test('rejects malformed request IDs and does not acknowledge until DSH accepts', async () => {
    const client = mockClient();
    const pending = Promise.withResolvers<{ accepted: boolean }>();
    client.promptSession.mockReturnValueOnce(pending.promise);
    const submissionId = randomUUID();
    const message = 'pending acceptance';
    expect((await request(AgentRoute.Chat, { submissionId: 'bad', message })).status).toBe(400);
    const stream = await request(AgentRoute.Chat, { submissionId, message });
    const output = stream.text();
    try {
      await vi.waitFor(() => expect(client.promptSession).toHaveBeenCalledTimes(1));
      expect((await (await request(AgentRoute.Submission, { submissionId })).json()).state)
        .toBe(CoworkSubmissionReceiptState.Stored);
    } finally {
      pending.resolve({ accepted: true });
    }
    expect(await output).toContain(AgentEvent.Accepted);
  });

  test('fails explicitly on DSH startup failure and can retry', async () => {
    mockClient();
    vi.mocked(DshHostManager.prototype.start).mockRejectedValueOnce(new Error(fakeSecret));
    const body = await (await request(AgentRoute.Chat, { message: 'test' })).text();
    expect(body).toContain(AgentError.DshUnavailable);
    expect(body).not.toContain(fakeSecret);
    expect(await (await request(AgentRoute.Chat, { message: 'test' })).text()).toContain(content);
  });

  test.each(['预算.xlsx', '合同.docx', '演示.pptx'])('keeps %s tools bound to the active editor and gates edits once', async filename => {
    const spec = officeEditorForPath(filename)!;
    const tool = spec.agent.guidance!.editTool;
    const events: Array<Record<string, unknown>> = [];
    const turn = new Turn(filename, event => events.push(event));
    expect(turn.tools?.map(entry => entry.name)).toEqual(spec.agent.tools.map(entry => entry.name));
    for (const entry of turn.tools!) expect(entry.inputSchema.properties.path.enum).toEqual([filename]);
    const pending = turn.execute(tool, { path: 'unrelated', expectedRevision: 3 });
    const approval = events.at(-1)!;
    expect(approval.type).toBe(AgentEvent.Approval);
    expect(approval.detail).toContain(filename);
    expect(approval.detail).not.toContain('unrelated');
    expect(turn.decide('wrong', true)).toBe(false);
    expect(turn.decide(approval.id, true)).toBe(true);
    expect(turn.decide(approval.id, true)).toBe(false);
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe(AgentEvent.Office));
    const office = events.at(-1)!;
    expect(office).toMatchObject({ filePath: filename, request: { tool, args: { path: filename, expectedRevision: 3 } } });
    const result = { content: [{ type: 'text', text: 'saved' }] };
    expect(turn.respond('wrong', result)).toBe(false);
    expect(turn.respond((office.request as { requestId: string }).requestId, result)).toBe(true);
    expect(await pending).toEqual(result);
  });

  test('queues simultaneous approvals and a refusal applies only to the corresponding call', async () => {
    const prompts: unknown[] = [];
    const turn = new Turn('', event => prompts.push(event.tool));
    const first = turn.confirmTool('first', '{}');
    const second = turn.confirmTool('second', '{}');
    expect(prompts).toEqual(['first']);
    expect(turn.decide(turn.approval?.id, false)).toBe(true);
    expect(await first).toBe(false);
    expect(prompts).toEqual(['first', 'second']);
    expect(turn.decide(turn.approval?.id, true)).toBe(true);
    expect(await second).toBe(true);
  });

  test.each(['decline', 'cancel'])('never delivers an edit after %s', async action => {
    const events: AgentEvent[] = [];
    const turn = new Turn('review.docx', event => events.push(event.type));
    const tool = turn.editor!.agent.guidance!.editTool;
    const pending = turn.execute(tool, {});
    if (action === 'cancel') {
      turn.controller.abort();
      await expect(pending).rejects.toThrow(AgentError.Cancelled);
    } else {
      turn.decide(turn.approval?.id, false);
      expect((await pending).isError).toBe(true);
      expect((await turn.execute(tool, {})).isError).toBe(true);
    }
    expect(events).not.toContain(AgentEvent.Office);
  });

  test('rejects paths outside the workspace and switches document scope each turn', async () => {
    mockClient();
    for (const name of ['A.docx', 'B.docx']) writeFileSync(join(directory, name), '');
    symlinkSync(join(directory, 'A.docx'), join(directory, 'link.docx'));
    for (const filePath of ['../outside.xlsx', 'link.docx']) {
      expect((await request(AgentRoute.Chat, { message: 'hello', filePath })).status).toBe(400);
    }
    const first = await (await request(AgentRoute.Chat, { message: 'hello', filePath: 'A.docx' })).text();
    const { id } = JSON.parse(first.split('\n')[0]);
    expect((await (await request(AgentRoute.Session(id))).json()).filePath).toBe('A.docx');
    await (await request(AgentRoute.Chat, { sessionId: id, message: 'review', filePath: 'B.docx' })).text();
    expect((await (await request(AgentRoute.Session(id))).json()).filePath).toBe('B.docx');
    api.forgetDocument('B.docx');
    expect((await (await request(AgentRoute.Session(id))).json()).filePath).toBeUndefined();
  });

  test('reserves automatic permissions for scheduled turns and keeps one conversation with separate run histories', async () => {
    const client = mockClient();
    const binding = vi.spyOn(DshHostManager.prototype, 'bindSessionContext');
    const { task, scheduler, close } = scheduledFixture(AgentId.Main, api.runTask);
    try {
      const first = await scheduler.runNow(task.id);
      expect(first).toMatchObject({ status: TaskStatus.Success, summary: content });
      expect(binding.mock.calls.at(-1)?.[0]).toMatchObject({ permissionPreset: DshPermissionPreset.FullAccess });
      const sessionId = first.sessionId!;
      scheduler.updateTask(task.id, { payload: { kind: PayloadKind.AgentTurn, message: 'Second run' } });
      client.createSession.mockResolvedValueOnce({ sessionId: 'native-2' });
      const second = await scheduler.runNow(task.id);
      expect(second).toMatchObject({ status: TaskStatus.Success, summary: content, sessionId });
      expect(client.createSession).toHaveBeenCalledTimes(2);
      const url = AgentRoute.Session(sessionId);
      const firstOnly = await (await request(url + '?runId=' + first.id)).json();
      expect(firstOnly.messages.map((item: { content: string }) => item.content)).toEqual(['Scheduled run', content]);
      expect(await (await request(url + '?runId=' + second.id)).text()).not.toContain('Scheduled run');
      expect((await (await request(url)).json()).messages).toHaveLength(4);
      const manual = await request(AgentRoute.Chat, { message: 'manual', sessionId, autoApprove: true, unattended: true });
      expect(await manual.text()).toContain(content);
      expect(binding.mock.calls.at(-1)?.[0].permissionPreset).toBe(DshPermissionPreset.WorkspaceWrite);
      expect((await (await request(AgentRoute.Sessions)).json()).sessions[0].scheduledTaskId).toBe(task.id);
    } finally { close(); }
  });
});
