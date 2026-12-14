import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { BUILTIN_MEMORY_TOOL_NAMES as MemoryTool } from '../../main/libs/dsh/dshHostBridgeWiring';
import { DeliveryMode, PayloadKind, RunDeliveryStatus, TaskStatus } from '../../scheduledTask/constants';
import { RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { SHEET_EDITOR } from '../../shared/office/editors';
import { SheetEditType } from '../../shared/office/sheet/sheetAgent';
import { PlatformRegistry } from '../../shared/platform';
import { MCP_HTTP, MCP_PREFIX, McpRoute } from '../mcp/constants';
import { createAgentApi } from './api';
import { AgentError, AgentEvent, AgentRoute } from './constants';
import { scheduledFixture } from './scheduledFixture';

// Optional integration test. Build the pinned runtime first for the DSH case.
// The isolated profile's only provider is an in-process, loopback-only HTTP fixture.

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')(
  'web host follows, resumes and calls the attached Office editor using DSH', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lobster-web-dsh-'));
    const workspace = join(directory, 'documents');
    mkdirSync(workspace);
    const filePath = 'sample.xlsx';
    const model = 'lobster-test';
    const tool = SHEET_EDITOR.agent.guidance.readTool;
    const editTool = SHEET_EDITOR.agent.guidance.editTool;
    const calls: Record<number, { name: string; args: object }> = {
      2: { name: tool, args: { path: filePath } },
      3: { name: editTool, args: { path: filePath, expectedRevision: 1, edits: [
        { type: SheetEditType.SetValues, range: 'A1', values: [[5]] },
      ] } },
      4: { name: 'read', args: { file_path: 'in.txt' } },
      5: { name: 'write', args: { file_path: 'out.txt', content: 'APPROVED' } },
      6: { name: 'read', args: { file_path: '../outside.txt' } },
      7: { name: 'write', args: { file_path: join(directory, 'declined.txt'), content: 'NEVER' } },
      9: { name: 'write', args: { file_path: 'unattended.txt', content: 'SCHEDULED' } },
      11: { name: MemoryTool.Save, args: { content: 'Remember fixture 42' } },
      12: { name: MemoryTool.Get, args: { path: 'MEMORY.md' } },
      13: { name: 'skill', args: { name: 'docx' } },
    };
    const requests: Array<{ model: string; messages: unknown[]; tools?: Array<{ function: { name: string } }> }> = [];
    const pause = Promise.withResolvers<void>();
    let mcpCalls = 0;
    const webhooks: unknown[] = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (request.url === '/delivery') {
        webhooks.push(JSON.parse(Buffer.concat(chunks).toString()));
        return response.writeHead(204).end();
      }
      if (request.url === '/mcp') {
        if (request.method !== 'POST') return response.writeHead(405).end();
        const rpc = JSON.parse(Buffer.concat(chunks).toString());
        if (!rpc.id && rpc.id !== 0) return response.writeHead(202).end();
        let result;
        if (rpc.method === 'initialize') {
          result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1' } };
        } else if (rpc.method === 'tools/list') {
          result = { tools: [{ name: 'probe', description: 'Test call', inputSchema: { type: 'object', properties: {} } }] };
        } else {
          mcpCalls++;
          result = { content: [{ type: 'text', text: 'MCP_RESULT' }] };
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      }
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (requests.length === 18) {
        pause.resolve();
        return;
      }
      const useTool = calls[requests.length];
      const delta = useTool
        ? { role: 'assistant', tool_calls: [{ id: 'call_TEST' + requests.length, type: 'function', index: 0,
          function: { name: useTool.name, arguments: JSON.stringify(useTool.args) } }] }
        : { role: 'assistant', content: 'Received.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta, finish_reason: null as string | null },
        { index: 0, delta: {}, finish_reason: useTool ? 'tool_calls' : 'stop' },
      ]) {
        response.write('data: ' + JSON.stringify({
          id: 'test', object: 'chat.completion.chunk', model, choices: [choice],
        }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No local provider');
      vi.stubEnv('LOBSTER_AGENT_DATA', directory);
      vi.stubEnv('OPENAI_API_KEY', '');
      vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
      vi.stubEnv('OPENAI_MODEL', model);
      const reports = join(workspace, 'reports');
      mkdirSync(reports);
      const sendProactiveMessage = vi.fn(async () => ({ messageId: 'local-only' }));
      const options = { dataDir: join(directory, 'data'), agentId: 'test-agent',
        imDelivery: () => ({ channelsBundleDir: directory, channelsBridge: { sendProactiveMessage } }),
        resolveCwd: (path: string) => path === reports ? reports : workspace };
      let agent = createAgentApi(workspace, { ...options, agent: { name: 'Sales', systemPrompt: 'Sales test profile.' } });
      const { scheduler, task, close } = scheduledFixture(options.agentId, (...args) => agent.runTask(...args));
      const post = (path: string, data: unknown) => agent(new Request('http://localhost' + path, {
        method: 'POST', body: JSON.stringify(data),
      }));
      writeFileSync(join(workspace, filePath), '');
      writeFileSync(join(workspace, 'in.txt'), 'TEXT-321');
      writeFileSync(join(directory, 'outside.txt'), 'OUTSIDE-987');
      try {
        let sessionId = '';
        let received = 0;
        const approvals = [];
        const mcp = await post(McpRoute.Create, { data: {
          name: 'Test MCP', url: 'http://127.0.0.1:' + address.port + '/mcp', transportType: MCP_HTTP,
        } });
        expect(mcp.ok).toBe(true);
        for (const message of ['First message', 'Use test workbook']) {
          const chat = await post(AgentRoute.Chat, { sessionId: sessionId || undefined, message, filePath });
          expect(chat.ok).toBe(true);
          const reader = chat.body!.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const event = JSON.parse(new TextDecoder().decode(value));
            if (event.type === AgentEvent.Session) {
              if (sessionId) expect(event.id).toBe(sessionId);
              sessionId = event.id;
            }
            if (event.type === AgentEvent.Error) throw new Error(event.error);
            if (event.type === AgentEvent.Approval) {
              approvals.push(event.tool);
              const allow = !event.detail.includes('declined.txt');
              expect((await post(AgentRoute.Approval(sessionId), { id: event.id, allow })).ok).toBe(true);
            }
            if (event.type === AgentEvent.Office) {
              expect([tool, editTool]).toContain(event.request.tool);
              const text = event.request.tool === tool ? 'RESULT-123' : 'EDITED-456';
              const result = { content: [{ type: 'text', text }] };
              const ack = await post(AgentRoute.Office(sessionId), { requestId: event.request.requestId, result });
              expect(ack.ok).toBe(true);
            }
            if (event.type === AgentEvent.Delta && event.text === 'Received.') received++;
          }
        }
        expect(received).toBe(2);
        expect(requests[0].tools?.some(entry => entry.function.name === tool)).toBe(true);
        expect(JSON.stringify(requests[1].messages)).toContain('First message');
        expect(JSON.stringify(requests[2].messages)).toContain('RESULT-123');
        expect(JSON.stringify(requests[3].messages)).toContain('EDITED-456');
        expect(JSON.stringify(requests[4].messages)).toContain('TEXT-321');
        expect(JSON.stringify(requests[6].messages)).toContain('OUTSIDE-987');
        expect(approvals).toContain(editTool);
        expect(readFileSync(join(workspace, 'out.txt'), 'utf8')).toBe('APPROVED');
        expect(existsSync(join(directory, 'declined.txt'))).toBe(false);
        const channel = PlatformRegistry.channelOf(RetainedImPlatform.Feishu);
        scheduler.updateTask(task.id, {
          delivery: { mode: DeliveryMode.Announce, channel, accountId: 'bot', to: 'oc_MixedCase' },
        });
        const scheduled = await scheduler.runNow(task.id);
        expect(scheduled.deliveryStatus).toBe(RunDeliveryStatus.Delivered);
        expect(sendProactiveMessage).toHaveBeenCalledWith({
          platform: channel, instanceId: 'bot', chatId: 'oc_MixedCase', text: 'Received.', workspaceRoot: workspace,
        });
        expect(scheduled).toMatchObject({ status: TaskStatus.Success, summary: 'Received.' });
        expect(requests.length).toBe(10);
        expect(readFileSync(join(workspace, 'unattended.txt'), 'utf8')).toBe('SCHEDULED');
        const alias = requests[0].tools?.find(entry => entry.function.name.startsWith(MCP_PREFIX))?.function.name;
        if (!alias) throw new Error('MCP tool was not registered');
        expect(requests[8].tools?.some(entry => entry.function.name === alias)).toBe(true);
        calls[15] = { name: alias, args: {} };
        for (const [message, approvalTool] of [
          ['Remember the fixture and load docx instructions', MemoryTool.Save],
          ['Call the MCP probe', alias],
        ]) {
          const nextChat = await post(AgentRoute.Chat, { sessionId, message });
          const reader = nextChat.body!.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const event = JSON.parse(new TextDecoder().decode(value));
            if (event.type === AgentEvent.Error) throw new Error(event.error);
            if (event.type === AgentEvent.Approval) {
              expect(event.tool).toBe(approvalTool);
              if (event.tool === alias) {
                expect(mcpCalls).toBe(0);
                expect(event.detail).toContain('Test MCP');
              }
              expect((await post(AgentRoute.Approval(sessionId), { id: event.id, allow: true })).ok).toBe(true);
            }
          }
        }
        expect(requests.length).toBe(16);
        expect(JSON.stringify(requests[12].messages.at(-1))).toContain('Remember fixture 42');
        expect(JSON.stringify(requests[13].messages.at(-1))).toContain('DOCX 文档创建与编辑指南');
        expect(mcpCalls).toBe(1);
        expect(JSON.stringify(requests[15].messages.at(-1))).toContain('MCP_RESULT');
        await agent.close();
        agent = createAgentApi(workspace, options);
        const resumed = await post(AgentRoute.Chat, { sessionId, message: 'Check history.' });
        expect(await resumed.text()).toContain('Received.');
        expect(JSON.stringify(requests[16].messages)).toContain('First message');
        const pending = await post(AgentRoute.Chat, { sessionId, message: 'Stop this turn.' });
        await pause.promise;
        // While an interactive turn is blocked, the very same agent runs a
        // scheduled turn with a different cwd, a real file write and MCP.
        calls[19] = { name: 'write', args: { file_path: 'report.txt', content: 'BACKGROUND' } };
        calls[20] = { name: alias, args: {} };
        scheduler.updateTask(task.id, {
          payload: { kind: PayloadKind.AgentTurn, message: 'Second report', workingDirectory: reports, timeoutSeconds: 25 },
          delivery: { mode: DeliveryMode.Webhook, to: 'http://127.0.0.1:' + address.port + '/delivery' },
        });
        const second = await scheduler.runNow(task.id);
        expect(second).toMatchObject({ status: TaskStatus.Success, sessionId: scheduled.sessionId,
          deliveryStatus: RunDeliveryStatus.Delivered, summary: 'Received.' });
        expect(webhooks).toEqual([expect.objectContaining({ taskId: task.id, summary: 'Received.' })]);
        expect(readFileSync(join(reports, 'report.txt'), 'utf8')).toBe('BACKGROUND');
        expect(existsSync(join(workspace, 'report.txt'))).toBe(false);
        expect(mcpCalls).toBe(2);
        expect(sendProactiveMessage).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(requests[20].messages.at(-1))).toContain('MCP_RESULT');
        expect((await post(AgentRoute.Stop(sessionId), {})).ok).toBe(true);
        expect(await pending.text()).toContain(AgentError.Cancelled);
      } finally {
        close();
        await agent.close();
      }
    } finally {
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
