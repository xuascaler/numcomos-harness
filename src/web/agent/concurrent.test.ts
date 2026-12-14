import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { createWorkspaces } from '../workspaces/api';
import { AgentError, AgentEvent, AgentRole, AgentRoute, type AgentSession } from './constants';

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')(
  'one agent can run two DSH sessions with independent models, working directories and cancellation', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lobster-parallel-')));
    const slow = { message: 'Check slow fixture', model: 'lobster-slow', cwd: join(root, 'slow') };
    const fast = { message: 'Check fast fixture', model: 'lobster-fast', cwd: join(root, 'fast') };
    const cancel = 'Cancel this follow-up';
    const marker = 'marker.txt';
    for (const session of [slow, fast]) {
      mkdirSync(session.cwd);
      writeFileSync(join(session.cwd, marker), 'DATA-' + session.model);
    }

    // Keep the first request open at the provider. The second session must
    // finish a real read and complete before the first can make progress.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const followUp = Promise.withResolvers<void>();
    const calls: Array<{ model: string; history: string }> = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, messages } = JSON.parse(Buffer.concat(chunks).toString());
      const history = JSON.stringify(messages);
      const index = calls.push({ model, history });
      if (index === 1) {
        entered.resolve();
        await release.promise;
      }
      if (history.includes(cancel)) {
        followUp.resolve();
        return;
      }
      const fixture = history.includes(slow.message) ? slow : fast;
      const read = calls.filter(call => call.history.includes(fixture.message)).length === 1;
      const delta = read
        ? { role: AgentRole.Assistant, tool_calls: [{ id: 'call_' + index, type: 'function', index: 0,
          function: { name: 'read', arguments: JSON.stringify({ file_path: marker }) } }] }
        : { role: AgentRole.Assistant, content: 'RESULT-' + fixture.model };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta, finish_reason: null as string | null },
        { index: 0, delta: {}, finish_reason: read ? 'tool_calls' : 'stop' },
      ]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    let api: ReturnType<typeof createWorkspaces> | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing local provider');
      vi.stubEnv('OPENAI_API_KEY', '');
      vi.stubEnv('OPENAI_MODEL', 'lobster-default');
      vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
      const handle = api = createWorkspaces(join(root, 'app'));
      const post = (path: string, body: object) => handle(new Request('http://localhost' + path, {
        method: 'POST', body: JSON.stringify(body), signal: controller.signal,
      }));
      const session = async (id: string): Promise<AgentSession> =>
        (await handle(new Request('http://localhost' + AgentRoute.Session(id)))).json();
      async function start(body: object) {
        const response = await post(AgentRoute.Chat, body);
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const decode = new TextDecoder();
        const first = JSON.parse(decode.decode((await reader.read()).value));
        expect(first.type).toBe(AgentEvent.Session);
        const output = (async () => {
          let text = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return text;
            text += decode.decode(value);
          }
        })();
        return { id: first.id as string, output };
      }

      const a = await start(slow);
      await Promise.race([entered.promise, a.output]);
      expect(calls[0]?.model).toBe(slow.model);
      const duplicate = await post(AgentRoute.Chat, { sessionId: a.id, message: 'Duplicate' });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ error: AgentError.Busy });

      const b = await start(fast);
      expect(b.id).not.toBe(a.id);
      expect(await b.output).toContain('RESULT-' + fast.model);
      expect(await session(a.id)).toMatchObject({ running: true, cwd: slow.cwd });
      expect(await session(b.id)).toMatchObject({ running: false, cwd: fast.cwd });

      const next = await start({ sessionId: b.id, model: fast.model, message: cancel });
      await Promise.race([followUp.promise, next.output]);
      expect((await post(AgentRoute.Stop(b.id), {})).ok).toBe(true);
      expect(await next.output).toContain(AgentError.Cancelled);
      expect((await session(a.id)).running).toBe(true);
      release.resolve();
      expect(await a.output).toContain('RESULT-' + slow.model);

      for (const [own, other, id] of [[slow, fast, a.id], [fast, slow, b.id]] as const) {
        const requests = calls.filter(call => call.history.includes(own.message));
        expect(requests.every(call => call.model === own.model)).toBe(true);
        expect(requests[1]?.history).toContain('DATA-' + own.model);
        expect(requests[1]?.history).not.toContain(other.message);
        const result = await session(id);
        expect(result.running).toBe(false);
        const replies = result.messages.filter(message => message.role === AgentRole.Assistant).map(message => message.content);
        expect(replies).toContain('RESULT-' + own.model);
        expect(replies).not.toContain('RESULT-' + other.model);
      }
    } finally {
      clearTimeout(timer);
      release.resolve();
      controller.abort();
      await api?.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
