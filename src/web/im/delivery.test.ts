import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { DeliveryMode, PayloadKind, RunDeliveryStatus, ScheduleKind, TaskStatus } from '../../scheduledTask/constants';
import { RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { PlatformRegistry } from '../../shared/platform';
import { TaskRoute } from '../tasks/constants';
import { createWorkspaces } from '../workspaces/api';
import { IM_ROUTE, ImMethod } from './constants';

// The actual bundle and its Weixin driver see only the in-process iLink fixture.
// No real account, token, remote model, external recipient or system profile is used.
test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')('discovers a Weixin target and delivers one scheduled report through DSH', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lobster-web-im-')));
  const peer = 'LocalCaseSensitivePeer';
  const summary = 'Local scheduled result';
  const context = 'fixture-context';
  const messages: unknown[] = [];
  const model = 'fixture';
  let received = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url;
    if (path === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const answer = { role: 'assistant', content: summary };
      for (const choice of [{ index: 0, delta: answer, finish_reason: null as string | null }, { index: 0, delta: {}, finish_reason: 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (path === '/ilink/bot/getupdates') {
      if (!received) {
        received = true;
        res.end(JSON.stringify({ ret: 0, msgs: [{ from_user_id: peer, context_token: context, message_type: 1,
          item_list: [{ type: 1, text_item: { text: '/help' } }] }] }));
      } else {
        setTimeout(() => res.end('{"ret":0,"msgs":[]}'), 300).unref();
      }
      return;
    }
    if (path === '/ilink/bot/sendmessage') messages.push(JSON.parse(Buffer.concat(chunks).toString()).msg);
    res.end('{"ret":0}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback fixture is unavailable');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('OPENAI_MODEL', model);
  vi.stubEnv('OPENAI_BASE_URL', baseUrl + '/v1');
  const api = createWorkspaces(join(home, 'app'));
  const post = async (route: string, data: object) => (await api(new Request('http://localhost' + route, {
    method: 'POST', body: JSON.stringify(data),
  }))).json();
  const rpc = (method: ImMethod, ...args: unknown[]) => post(IM_ROUTE, { method, args });
  try {
    const channel = PlatformRegistry.channelOf(RetainedImPlatform.Weixin);
    const saved = await rpc(ImMethod.SetConfig, {
      weixin: { enabled: true, accountId: 'local', botToken: 'fixture', baseUrl, allowFrom: [peer] },
    });
    expect(saved).toMatchObject({ success: true });
    await vi.waitFor(async () => {
      const result = await rpc(ImMethod.ListChannelConversations, channel);
      expect(result.conversations).toMatchObject([{ conversationId: peer }]);
    }, { timeout: 8000, interval: 100 });
    await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0), { timeout: 8000 });
    messages.length = 0;
    const { task } = await post(TaskRoute.Create, {
      name: 'Report', enabled: false, schedule: { kind: ScheduleKind.Every, everyMs: 3600000 },
      payload: { kind: PayloadKind.AgentTurn, message: 'Generate fixture' },
      delivery: { mode: DeliveryMode.Announce, channel, to: peer },
    });
    expect((await post(TaskRoute.Run, { id: task.id })).ok).toBe(true);
    await vi.waitFor(async () => {
      const { runs } = await post(TaskRoute.Runs, { taskId: task.id });
      expect(runs[0]).toMatchObject({ status: TaskStatus.Success, deliveryStatus: RunDeliveryStatus.Delivered, summary });
    }, { timeout: 20000, interval: 100 });
    expect(messages).toMatchObject([{ to_user_id: peer, context_token: context, item_list: [{ text_item: { text: summary } }] }]);
  } finally {
    await api.close();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
