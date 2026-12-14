import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { AgentId, SubagentCollaborationMode } from '../../shared/agent/constants';
import { SubagentToolName } from '../../shared/cowork/subagent';
import { AgentEvent, type AgentMessage, AgentRole, AgentRoute, SubagentAction } from '../agent/constants';
import { SessionStore } from '../agent/store';
import { createWorkspaces } from './api';
import { WORKSPACES_ROUTE } from './constants';
import { buildRoster } from './delegation';
import { createRegistry } from './registry';

test('uses the desktop collaborator roster, independent directories and explicit access lists', () => {
  const home = mkdtempSync(join(tmpdir(), 'lobster-roster-'));
  const registry = createRegistry(home);
  const store = new SessionStore(home, {
    dataDir: home, agentId: AgentId.Main, listAgents: registry.list, workingDirectoryFor: id => join(home, id),
  });
  try {
    let target = registry.save({ name: 'Writer', systemPrompt: 'Write reports.' });
    const roster = () => buildRoster(store, [], 'test');
    expect(roster()[0].collaborationMode).toBe(SubagentCollaborationMode.All);
    expect(roster()[1].workingDirectory).toBeUndefined();
    target = registry.save({ workingDirectory: join(home, target.id) }, target);
    expect(roster()[1]).toMatchObject({ id: target.id, workingDirectory: join(home, target.id), systemPrompt: target.systemPrompt });
    registry.save({ subagentCollaborationMode: SubagentCollaborationMode.Allowlist,
      subagentAllowAgentIds: [target.id, AgentId.Main] }, registry.find(AgentId.Main));
    expect(roster()[0].allowAgentIds).toEqual([target.id]);
    registry.save({ enabled: false }, target);
    expect(roster()).toHaveLength(1);
    registry.save({ subagentCollaborationMode: SubagentCollaborationMode.Disabled }, registry.find(AgentId.Main));
    expect(roster()[0].collaborationMode).toBe(SubagentCollaborationMode.Disabled);
  } finally {
    store.close();
    registry.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1').each([true, false])(
  'a real DSH specialist delivers files and retains history across restart (explicit directory %s)', async explicit => {
    const home = mkdtempSync(join(tmpdir(), 'lobster-collaboration-'));
    const parent = join(home, 'lead');
    const writer = explicit ? join(parent, 'writer') : parent;
    const outside = join(home, 'outside.txt');
    mkdirSync(parent);
    if (explicit) mkdirSync(writer);
    const file = join(writer, 'report.md');
    const model = 'lobster-test';
    let target = '';
    const messages: string[] = [];
    let launched = false;
    let written = false;
    let attemptedOutside = false;
    let read = false;
    const names = new Set<string>();
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const history = JSON.stringify(payload.messages);
      const child = history.includes('SPECIALIST-ROLE');
      messages.push(history);
      for (const t of payload.tools ?? []) names.add(t.function.name);
      let call: { name: string; args: object } | undefined;
      if (!launched) {
        launched = true;
        call = { name: SubagentToolName.DshSpawn, args: {
          agent_id: target, description: 'Write a short report', prompt: 'Write ' + file + ' in your working directory.',
        } };
      } else if (child && !written) {
        written = true;
        call = { name: 'write', args: { file_path: 'report.md', content: 'CROSS-AGENT-FILE-42' } };
      } else if (child && !attemptedOutside) {
        attemptedOutside = true;
        call = { name: 'write', args: { file_path: outside, content: 'MUST-NOT-ESCAPE-PARENT' } };
      } else if (!child && history.includes('SPECIALIST-COMPLETE') && !read) {
        read = true;
        call = { name: 'read', args: { file_path: file } };
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ id: 'call_' + messages.length, type: 'function', index: 0,
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: child ? 'SPECIALIST-COMPLETE ' + file : 'Parent reply.' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ index: 0, delta, finish_reason: null as string | null },
        { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENAI_MODEL', model);
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
    let api = createWorkspaces(join(home, 'app'));
    const post = (url: string, data: object) => api(new Request('http://localhost' + url, {
      method: 'POST', body: JSON.stringify(data),
    }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    try {
      const result = await post(WORKSPACES_ROUTE, {
        name: 'Editor', description: 'Write reports', workingDirectory: explicit ? writer : '', systemPrompt: 'SPECIALIST-ROLE',
      });
      target = (await result.json()).agent.id;
      const chat = await api(new Request('http://localhost' + AgentRoute.Chat, {
        method: 'POST', body: JSON.stringify({ message: 'Ask the Editor to create the report.', cwd: parent }),
        signal: controller.signal,
      }));
      const reader = chat.body!.getReader();
      let parentSessionId = '';
      const live: AgentMessage[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const event = JSON.parse(new TextDecoder().decode(value));
        if (event.type === AgentEvent.Session) parentSessionId = event.id;
        if (event.type === AgentEvent.Tool && event.message) live.push(event.message);
        if (event.type === AgentEvent.Error) throw new Error(event.error);
        if (event.type === AgentEvent.Approval) {
          expect((await post(AgentRoute.Approval(parentSessionId), { id: event.id, allow: true })).ok).toBe(true);
        }
      }
      expect(names).toContain(SubagentToolName.DshSpawn);
      expect(existsSync(file), messages.map(item => item.slice(-550)).join('\n')).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain('CROSS-AGENT-FILE-42');
      expect(existsSync(join(parent, 'report.md'))).toBe(!explicit);
      expect(attemptedOutside).toBe(true);
      expect(existsSync(outside)).toBe(false);
      expect(read).toBe(true);
      expect(messages.at(-1)).toContain('CROSS-AGENT-FILE-42');
      const catalog = async () => (await post(AgentRoute.Subagents, { action: SubagentAction.List, parentSessionId })).json();
      const { runs } = await catalog();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ agentId: target, status: 'done' });
      const spawn = live.find(message => message.role === AgentRole.ToolUse);
      expect(spawn?.metadata?.toolName).toBe(SubagentToolName.DshSpawn);
      expect(live.find(message => message.role === AgentRole.ToolResult)?.metadata).toMatchObject({
        toolUseId: spawn?.metadata?.toolUseId, subagentRunId: expect.any(String),
      });
      await api.close();
      api = createWorkspaces(join(home, 'app'));
      const saved = await api(new Request('http://localhost' + AgentRoute.Session(parentSessionId)));
      expect((await saved.json()).messages).toEqual(expect.arrayContaining(live));
      expect((await catalog()).runs[0].id).toBe(runs[0].id);
      const history = await post(AgentRoute.Subagents, { action: SubagentAction.History, parentSessionId, agentId: runs[0].id });
      expect(await history.text()).toContain('SPECIALIST-COMPLETE');
    } finally {
      clearTimeout(timer);
      await api.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  }, 70_000);
