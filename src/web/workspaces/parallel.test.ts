import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { AgentId } from '../../shared/agent/constants';
import { AgentEvent, AgentRole, AgentRoute } from '../agent/constants';
import { agentEvents } from '../stream';
import { createWorkspaces } from './api';
import { AGENT_HEADER, WORKSPACES_ROUTE } from './constants';

test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('parallel agents share DSH but route pictures, questions and replies to the owner', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lobster-parallel-')));
  const model = 'vision';
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const seen: string[] = [];
  const question = { id: 'color', header: 'Color', question: 'Choose a color?', options: [
    { label: 'Blue', description: 'Ocean' }, { label: 'Green', description: 'Forest' },
  ] };
  const ask = 'ask_user_question';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const history = JSON.stringify(body.messages);
    const mine = history.includes('QUESTION-SPECIALIST');
    const first = mine && !seen.some(row => row.includes('QUESTION-SPECIALIST'));
    seen.push(history);
    const delta = first ? { role: AgentRole.Assistant, tool_calls: [{ id: 'call_question', type: 'function', index: 0,
      function: { name: ask, arguments: JSON.stringify({ questions: [question] }) } }] }
      : { role: AgentRole.Assistant, content: mine ? 'ANSWER-FROM-B' : 'ANSWER-FROM-A' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ index: 0, delta, finish_reason: null as string | null }, { index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture');
  vi.stubEnv('OPENAI_API_KEY', '');
  const api = createWorkspaces(join(home, 'data'));
  const call = (path: string, body?: object, agent: string = AgentId.Main) => api(new Request('http://localhost' + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { [AGENT_HEADER]: agent },
  }));
  try {
    const config = { model, defaultProvider: 'custom_0', providers: {
      custom_0: { baseUrl: 'http://127.0.0.1:' + address.port + '/v1', models: [{ id: model, supportsImage: true }] },
    } };
    expect((await call(AgentRoute.Config, config)).ok).toBe(true);
    const other = (await (await call(WORKSPACES_ROUTE, { name: 'Questions' })).json()).agent.id;
    const response = await call(AgentRoute.Chat, { message: 'QUESTION-SPECIALIST. Ask me about the attached dot.',
      imageAttachments: [{ name: 'dot.png', mimeType: 'image/png', base64Data: image }] }, other);
    let session = '';
    let asked = false;
    for await (const value of agentEvents(response.body!)) {
      const event = value as { type: AgentEvent; id: string; toolInput?: { questions?: unknown[] }; error?: string };
      if (event.type === AgentEvent.Session) session = event.id;
      if (event.type === AgentEvent.Error) throw new Error(event.error);
      if (event.type === AgentEvent.Approval) {
        asked = true;
        expect(event.toolInput?.questions?.[0]).toMatchObject({ id: question.id });
        const answer = { id: event.id, allow: true,
          result: { behavior: 'allow', updatedInput: { answers: [{ id: question.id, selected: ['Blue'] }] } } };
        expect((await call(AgentRoute.Approval(session), answer)).ok).toBe(false);
        const main = await call(AgentRoute.Chat, { message: 'PARALLEL-A' });
        expect(await main.text()).toContain('ANSWER-FROM-A');
        expect((await call(AgentRoute.Approval(session), answer, other)).ok).toBe(true);
      }
    }
    expect(asked, seen.at(-1)?.slice(-600)).toBe(true);
    // DSH may transcode the inline original (currently PNG to WebP).
    expect(seen[0]).toMatch(/"image_url":\{"url":"data:image\/(png|webp);base64,[A-Za-z0-9+/]+=*/);
    expect(seen[1]).not.toContain('QUESTION-SPECIALIST');
    expect(JSON.parse(seen.at(-1)!).some((message: { role: string; content: unknown }) =>
      message.role === 'tool' && JSON.stringify(message.content).includes('Blue'))).toBe(true);
    expect(seen.at(-1)).not.toContain('PARALLEL-A');
    const restored = await (await call(AgentRoute.Session(session), undefined, other)).json();
    expect(JSON.stringify(restored.messages)).toContain('ANSWER-FROM-B');
    expect((await call(AgentRoute.Session(session))).status).toBe(404);
  } finally {
    await api.close();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
