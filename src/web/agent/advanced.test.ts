import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test, vi } from 'vitest';

import { CoworkBtwStatus } from '../../shared/cowork/btw';
import { CoworkIpcChannel as Action, CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { CoworkMessageEditPhase } from '../../shared/cowork/messageEdit';
import { CoworkSideChatIpcChannel as Side } from '../../shared/cowork/sideChat';
import { DshDeliveryOutcome } from '../../shared/dshEngine/hostConstants';
import { LocalNotice } from '../../shared/localWeb/constants';
import { attachSubagents } from '../workspaces/delegation';
import { bindAdvancedStore, nextPinOrder, searchHistory } from './advancedStore';
import { createAgentApi } from './api';
import { AgentEvent, AgentRole, AgentRoute } from './constants';
import { sessionMessage } from './messages';
import { SessionStore } from './store';

describe('desktop chat history in the local web store', () => {
  test('recovers interrupted interactive tasks only once without losing native sessions or replaying user input', () => {
    const root = mkdtempSync(join(tmpdir(), 'lobster-interrupted-'));
    const open = (agentId = 'first') => {
      const store = new SessionStore(root, { agentId, dataDir: root });
      attachSubagents(store, { setSubagentBindingHandler: vi.fn() } as unknown as Parameters<typeof attachSubagents>[1]);
      bindAdvancedStore(store.db);
      return store;
    };
    let store = open();
    const other = open('second');
    try {
      other.create('other', 'Other', root);
      other.updateSession('other', { status: Status.Running });
      store.create('job', 'Job', root, 'schedule');
      store.updateSession('job', { status: Status.Running });
      store.create('chat', 'Chat', root);
      store.updateSession('chat', { status: Status.Running, claudeSessionId: 'dsh:native' });
      store.addMessage('chat', { type: AgentRole.User, content: 'first', metadata: { webAccepted: true, submissionOwner: 'first' } });
      store.addMessage('chat', { type: AgentRole.ToolResult, content: 'saved' });
      store.addMessage('chat', { type: AgentRole.User, content: 'next', metadata: { submissionOwner: 'first' } });
      for (let restart = 0; restart < 2; restart++) {
        store.close();
        store = open();
        expect(store.row('chat')).toMatchObject({ status: Status.Idle, nativeId: 'dsh:native' });
        expect(store.messages('chat').map(sessionMessage)).toMatchObject([
          { content: 'first', metadata: { dshDelivery: undefined } },
          { content: 'saved' },
          { content: 'next', metadata: { dshDelivery: DshDeliveryOutcome.Unconfirmed } },
          { role: AgentRole.System, metadata: { kind: LocalNotice.Interrupted } },
        ]);
        expect(store.messages('job')).toHaveLength(0);
        expect(other.row('other')?.status).toBe(Status.Running);
        expect(other.messages('other')).toHaveLength(0);
      }
    } finally {
      other.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('can rewind and switch native logs, retaining other agents and pending edit recovery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lobster-advanced-store-'));
    const first = new SessionStore(root, { agentId: 'first', dataDir: root });
    const attach = (store: SessionStore) => {
      attachSubagents(store, { setSubagentBindingHandler: vi.fn() } as unknown as Parameters<typeof attachSubagents>[1]);
      bindAdvancedStore(store.db);
    };
    try {
      attach(first);
      first.create('one', 'Task', root);
      first.addMessage('one', { type: AgentRole.User, content: 'old' }, 1, { id: 'u1' });
      first.addMessage('one', { type: AgentRole.Assistant, content: 'old answer' });
      first.updateSession('one', { status: Status.Completed, claudeSessionId: 'dsh:one' });
      const second = new SessionStore(root, { agentId: 'second', dataDir: root });
      try {
        attach(second);
        second.create('two', 'Task 2', root);
        second.addMessage('two', { type: AgentRole.User, content: 'independent' });
        second.updateSession('two', { status: Status.Running, claudeSessionId: 'dsh:two' });
        expect(second.row('one')).toBeUndefined();
        const operation = {
          operationId: 'op', sessionId: 'one', sessionKey: '', messageId: 'u1', prompt: 'new',
          phase: CoworkMessageEditPhase.Prepared, runId: 'r', prefixEntryIds: [] as string[],
          dsh: { originalSessionId: 'dsh:one', forkedSessionId: 'dsh:new' },
        };
        first.messageEdits.prepare(operation);
        first.messageEdits.truncate(operation);
        expect(first.messages('one')).toHaveLength(0);
        expect(first.row('one')).toMatchObject({ status: Status.Idle, nativeId: 'dsh:new' });
        first.messageEdits.restore(operation);
        expect(first.messages('one')).toHaveLength(2);
        expect(first.row('one')).toMatchObject({ status: Status.Completed, nativeId: 'dsh:one' });
        operation.operationId = 'second';
        first.messageEdits.prepare(operation);
        first.messageEdits.truncate(operation);
        first.addMessage('one', { type: AgentRole.User, content: 'new' }, 2, { id: 'u2' });
        first.messageVersions.recordDshEdit(operation, 'u2');
        expect(first.messageVersions.switchDshVersion('one', 'u2', 1)).toBe('u1');
        expect(first.messages('one').map(item => item.content)).toEqual(['old', 'old answer']);
        expect(first.row('one')?.nativeId).toBe('dsh:one');
        expect(first.messageVersions.switchDshVersion('one', 'u1', 2)).toBe('u2');
        expect(first.messages('one')[0].metadata?.messageVersion).toEqual({ index: 2, count: 2 });
        expect(second.row('two')).toMatchObject({ status: Status.Running, nativeId: 'dsh:two' });
        expect(second.messages('two')[0].content).toBe('independent');
        first.addMessage('one', { type: AgentRole.Assistant, content: '5%_seen' });
        first.addMessage('one', { type: AgentRole.Assistant, content: '5%_hidden', metadata: { isThinking: true } });
        first.addMessage('one', { type: AgentRole.Assistant, content: '50' });
        expect(searchHistory(first.db, 'first', '5%_', 10)).toMatchObject([{ sessionId: 'one', matchCount: 1 }]);
        expect(searchHistory(first.db, 'first', 'independent', 10)).toHaveLength(0);
        const order = nextPinOrder(first.db);
        first.db.prepare('UPDATE sessions SET pinned=1,pinOrder=? WHERE id=?').run(order, 'one');
        expect(nextPinOrder(second.db)).toBeGreaterThan(order);
      } finally {
        second.close();
      }
    } finally {
      first.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('advanced actions use the bundled DSH on an isolated loopback model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lobster-advanced-dsh-'));
  const workspace = join(root, 'docs');
  mkdirSync(workspace);
  const model = 'test-model';
  let count = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume the local fixture request */ }
    const delta = { role: AgentRole.Assistant, content: 'Reply ' + ++count };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ index: 0, delta, finish_reason: null as string | null }, { index: 0, delta: {}, finish_reason: 'stop' }]) {
      response.write('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
    }
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local provider');
    vi.stubEnv('LOBSTER_AGENT_DATA', root);
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENAI_MODEL', model);
    const api = createAgentApi(workspace);
    const request = (path: string, body?: object) => api(new Request('http://localhost' + path, body && {
      method: 'POST', body: JSON.stringify(body),
    }));
    try {
      const chat = await request(AgentRoute.Chat, { message: 'initial question' });
      const packets = (await chat.text()).trim().split('\n').map(line => JSON.parse(line));
      expect(packets.at(-1)?.type).toBe(AgentEvent.Done);
      const { id, messageId } = packets[0];
      const state = async (sessionId = id) => (await request(AgentRoute.Session(sessionId))).json();
      const action = async (name: string, payload: object = {}) =>
        (await request(AgentRoute.Advanced, { action: name, sessionId: id, ...payload })).json();
      expect(await action(Action.CheckMessageEdit, { messageId })).toMatchObject({ success: true });
      expect(await action(Action.GetSessionContextUsage)).toMatchObject({ success: true });
      const diagnostics = await request(AgentRoute.Advanced, { action: Action.ExportSessionDiagnostics, sessionId: id });
      expect(Buffer.from(await diagnostics.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
      const fork = await action(Action.ForkSession);
      expect(fork).toMatchObject({ success: true });
      expect(await state(fork.forkId)).toMatchObject({ parentSessionId: id });
      const result = await action(Action.EditMessage, { messageId, prompt: 'new question' });
      expect(result).toMatchObject({ success: true });
      await vi.waitFor(async () => expect((await state()).running).toBe(false), { timeout: 15000 });
      const edited = await state();
      expect(edited.messages[0].content).toBe('new question');
      expect(await action(Action.SwitchMessageVersion, { messageId: edited.messages[0].messageId, targetIndex: 1 })).toMatchObject({ success: true });
      expect((await state()).messages[0].content).toBe('initial question');
      expect(await action(Action.SubmitBtw, { runId: 'btw-1', question: 'optional' })).toMatchObject({
        success: true, result: { status: CoworkBtwStatus.Answered },
      });
      const { sideChat } = await action(Side.Create, { parentSessionId: id });
      const context = { parentSessionId: id, sideChatId: sideChat.id };
      expect(await action(Side.Get, { ...context, parentSessionId: fork.forkId })).toMatchObject({ success: false });
      const stream = await request(AgentRoute.Advanced, { action: Side.SendMessage, ...context, prompt: 'side question' });
      const events = (await stream.text()).trim().split('\n').map(line => JSON.parse(line));
      expect(events.some(event => event.action === Side.StreamMessage)).toBe(true);
      const sideResult = await action(Side.Get, context);
      expect(sideResult.sideChat.messages.map((item: { content: string }) => item.content).join(' ')).toContain('Reply');
      expect((await state()).messages.map((item: { content: string }) => item.content)).not.toContain('side question');
      const promoted = await action(Side.Promote, context);
      expect(promoted.success).toBe(true);
      expect((await state(promoted.sessionId)).messages.map((item: { content: string }) => item.content)).toContain('side question');
      expect(await action(Side.Delete, context)).toMatchObject({ success: true });
      expect(await action(Action.CompactSessionContext)).toMatchObject({ success: true });
      expect(await action(Action.GoalCommand, { command: '/goal status' })).toMatchObject({ success: true });
      expect(await action(Action.GoalCommand, { command: '/goal start Review the plan.' })).toMatchObject({ success: true });
      expect((await state()).goal?.objective).toContain('Review the plan.');
      await request(AgentRoute.Stop(id), {});
      expect(await action(Action.GoalCommand, { command: '/goal clear' })).toMatchObject({ success: true });
      expect((await state()).goal).toBeNull();
    } finally {
      await api.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);
