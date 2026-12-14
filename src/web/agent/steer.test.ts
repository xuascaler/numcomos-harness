import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { CoworkSubmissionReceiptState as Receipt, desktopRequestId } from '../../shared/cowork/constants';
import { CoworkSteerStatus } from '../../shared/cowork/steer';
import { createAgentApi } from './api';
import { AgentError, AgentEvent, AgentRole, AgentRoute, type AgentSession } from './constants';

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')(
  'live DSH steers enter the original session without a stop and admission survives a web restart', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'web-steer-')));
    const marker = 'MARKER-FOR-CONTINUATION';
    writeFileSync(join(root, 'fixture.txt'), marker);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: string[] = [];
    const reply = 'Confirmed guidance';
    const provider = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, messages } = JSON.parse(Buffer.concat(chunks).toString());
      const first = requests.push(JSON.stringify(messages)) === 1;
      if (first) {
        entered.resolve();
        await release.promise;
      }
      const delta = first
        ? { role: AgentRole.Assistant, tool_calls: [{ index: 0, id: 'call_read', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ file_path: 'fixture.txt' }) } }] }
        : { role: AgentRole.Assistant, content: reply };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ index: 0, delta, finish_reason: null as string | null },
        { index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server');
    vi.stubEnv('OPENAI_MODEL', 'mock-local');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
    vi.stubEnv('LOBSTER_AGENT_DATA', join(root, '.agent'));
    let api = createAgentApi(root);
    const request = (path: string, data?: object) => api(new Request('http://localhost' + path,
      data ? { method: 'POST', body: JSON.stringify(data) } : {}));
    const post = async (path: string, data: object) => (await request(path, data)).json();
    try {
      const submissionId = randomUUID();
      const message = 'Read fixture.txt, then complete the assignment';
      const first = await request(AgentRoute.Chat, { submissionId, message });
      const reader = first.body!.getReader();
      const decode = new TextDecoder();
      const initial = JSON.parse(decode.decode((await reader.read()).value));
      expect(initial).toMatchObject({ type: AgentEvent.Session, messageId: submissionId, requestId: desktopRequestId(submissionId) });
      const sessionId = initial.id;
      const result = (async () => {
        const events = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return events;
          events.push(JSON.parse(decode.decode(value)));
        }
      })();
      await Promise.race([entered.promise, result]);
      expect(requests).toHaveLength(1);
      const receipt = () => post(AgentRoute.Submission, { submissionId });
      expect(await receipt()).toMatchObject({ sessionId, state: Receipt.Accepted, message: { id: submissionId, content: message } });
      const text = 'Also apply WEB-STEER-TEST to this assignment';
      const steer = { clientSteerId: 'steer-' + randomUUID(), text };
      const send = () => post(AgentRoute.Steer(sessionId), steer);
      expect(await send()).toMatchObject({ success: true, status: CoworkSteerStatus.Accepted });
      expect(await send()).toMatchObject({ success: true });
      release.resolve();
      const events = await result;
      expect(events.filter(event => event.type === AgentEvent.UserMessage)).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: AgentEvent.Done });
      expect(requests.slice(1).some(item => item.includes(text))).toBe(true);
      expect(requests.slice(1).some(item => item.includes(marker))).toBe(true);
      expect((await request(AgentRoute.Chat, { submissionId, sessionId, message })).status).toBe(409);
      await api.close();
      api = createAgentApi(root);
      expect(await receipt()).toMatchObject({ sessionId, state: Receipt.Accepted });
      const row: AgentSession = await (await request(AgentRoute.Session(sessionId))).json();
      expect(row.messages.filter(item => item.role === AgentRole.User).map(item => item.content)).toEqual([message, text]);
      expect(row.messages.at(-1)?.content).toBe(reply);
      expect(await post(AgentRoute.Steer(sessionId), { ...steer, clientSteerId: 'steer-' + randomUUID() }))
        .toEqual({ error: AgentError.NoTurn });
    } finally {
      release.resolve();
      await api.close();
      provider.closeAllConnections();
      provider.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
