import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { t } from '../../main/i18n';
import { BUILTIN_SCHEDULE_TOOL_NAME, LobsterScheduleAction } from '../../main/libs/dsh/dshHostBridgeWiring';
import { ScheduleKind } from '../../scheduledTask/constants';
import { DshPermissionPreset, RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { ImCommandAllowPolicy, ImSlashCommand } from '../../shared/im/commands';
import { AgentError, AgentRole, AgentRoute, type AgentSession } from '../agent/constants';
import { TaskRoute } from '../tasks/constants';
import { createWorkspaces } from '../workspaces/api';
import { AGENT_HEADER, WORKSPACES_ROUTE } from '../workspaces/constants';
import { IM_ROUTE, ImMethod } from './constants';

// Only the model and iLink endpoints are simulated. The real Weixin driver,
// specialist's DSH runtime, approval relay and Cowork session store run headless.
test.runIf(process.env.LOBSTER_WEB_TEST_DSH === '1')(
  'Weixin resumes its specialist and shares IM and web approvals across a context reset', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'lobster-web-im-chat-')));
    const peer = 'LocalCaseSensitivePeer';
    const guest = 'LocalGuest';
    const persona = 'QA-WEIXIN-SPECIALIST';
    const model = 'fixture';
    const first = 'QA-REMEMBER-28';
    const second = 'QA-CREATE-PAUSED-SCHEDULE';
    const fresh = 'QA-FRESH-CONTEXT-SECOND-SCHEDULE';
    const firstAnswer = 'QA-REMEMBERED';
    const secondAnswer = 'QA-SCHEDULED';
    const freshAnswer = 'QA-NEW-REPLY';
    const job = 'Review the local fixture';
    const incoming: object[] = [];
    const replies: { peer: string; token: string; text: string }[] = [];
    const histories: string[] = [];
    let sequence = 0;
    function send(text: string, sender = peer) {
      const id = String(++sequence);
      const token = 'context-' + id;
      incoming.push({
        from_user_id: sender, message_id: id, context_token: token, message_type: 1,
        item_list: [{ type: 1, text_item: { text } }],
      });
      return token;
    }
    const waitReply = (token: string, text: string, recipient = peer) => vi.waitFor(() => {
      expect(replies).toContainEqual({ peer: recipient, token, text: expect.stringContaining(text) });
    }, { timeout: 20_000, interval: 100 });
    const requested = new Set<string>();
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (req.url === '/v1/chat/completions') {
        const history = JSON.stringify(JSON.parse(body).messages);
        histories.push(history);
        const prompt = history.includes(fresh) ? fresh : history.includes(second) ? second : first;
        const call = prompt !== first && !requested.has(prompt);
        if (call) requested.add(prompt);
        const content = prompt === fresh ? freshAnswer : prompt === second ? secondAnswer : firstAnswer;
        const delta = call ? { role: 'assistant', tool_calls: [{
          id: 'call_paused_schedule_' + requested.size, type: 'function', index: 0, function: {
            name: BUILTIN_SCHEDULE_TOOL_NAME, arguments: JSON.stringify({
              action: LobsterScheduleAction.Create, name: 'Paused ' + requested.size,
              prompt: prompt === fresh ? 'Never create this task' : job, enabled: false,
              scheduleKind: ScheduleKind.Every, everyMinutes: 60,
            }),
          },
        }] } : { role: 'assistant', content };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const choice of [{ index: 0, delta, finish_reason: null as string | null },
          { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
          res.write('data: ' + JSON.stringify({ id: model, object: 'chat.completion.chunk', model, choices: [choice] }) + '\n\n');
        }
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/ilink/bot/getupdates') {
        setTimeout(() => {
          if (!res.destroyed) res.end(JSON.stringify({ ret: 0, msgs: incoming.splice(0) }));
        }, 100).unref();
        return;
      }
      if (req.url === '/ilink/bot/sendmessage') {
        const { msg } = JSON.parse(body);
        replies.push({ peer: msg.to_user_id, token: msg.context_token, text: msg.item_list[0].text_item.text });
      }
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
    const open = () => createWorkspaces(join(home, 'app'));
    let api = open();
    const request = async (route: string, data?: object, agentId?: string) => (await api(new Request('http://localhost' + route, {
      headers: agentId ? { [AGENT_HEADER]: agentId } : {},
      ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
    }))).json();
    try {
      const { agent } = await request(WORKSPACES_ROUTE, { name: 'Reviewer', systemPrompt: persona });
      const read = (route: string) => request(route, undefined, agent.id);
      const saved = await request(IM_ROUTE, { method: ImMethod.SetConfig, args: [{
        weixin: { enabled: true, accountId: 'local', botToken: 'fixture', baseUrl, allowFrom: [peer, guest] },
        settings: {
          platformAgentBindings: { [RetainedImPlatform.Weixin]: agent.id },
          commandPolicy: { allow: ImCommandAllowPolicy.Admins, admins: [peer] },
        },
      }] });
      expect(saved).toMatchObject({ success: true });
      send('Ignore this sender', 'UnlistedPeer');
      const denied = send('/' + ImSlashCommand.Permission + ' ' + DshPermissionPreset.FullAccess, guest);
      await waitReply(denied, t('imCommandPermissionDenied'), guest);
      expect(histories).toHaveLength(0);
      await waitReply(send(first), firstAnswer);
      expect(histories).toHaveLength(1);
      expect(histories[0]).toContain(persona);
      expect(histories[0]).toContain(first);
      const { sessions } = await read(AgentRoute.Sessions);
      expect(sessions).toMatchObject([{ agentId: agent.id, imPlatform: RetainedImPlatform.Weixin }]);
      const id = sessions[0].id;
      const changes = () => request(IM_ROUTE, { method: ImMethod.ListImSessions, args: [] });
      expect((await changes()).imSessions).toMatchObject([{ id, agentId: agent.id, running: false }]);
      // No browser, credentials resubmission, or explicit gateway start after restart.
      await api.close();
      api = open();
      await waitReply(send(second), t('imApprovalPromptHeader'));
      expect(histories[1]).toContain(firstAnswer);
      expect((await changes()).imSessions).toMatchObject([{ id, agentId: agent.id, running: true }]);
      expect((await read(TaskRoute.List)).tasks).toEqual([]);
      const approval = send('1');
      await waitReply(approval, t('imApprovalAllowedOnceAck'));
      await waitReply(approval, secondAnswer);
      expect(replies.filter(reply => reply.text.includes(t('imApprovalPromptHeader')))).toHaveLength(1);
      expect((await read(TaskRoute.List)).tasks).toMatchObject([{ enabled: false, payload: { message: job } }]);
      await waitReply(send('/' + ImSlashCommand.New), t('imCommandNewSessionCreated'));
      expect(histories).toHaveLength(3);
      const next = send(fresh);
      await waitReply(next, t('imApprovalPromptHeader'));
      expect(histories[3]).not.toContain(first);
      expect(histories[3]).not.toContain(second);
      const pending: AgentSession = await read(AgentRoute.Session(id));
      expect(pending.approval).toMatchObject({ id: expect.any(String), tool: BUILTIN_SCHEDULE_TOOL_NAME });
      const decide = (allow: boolean) => request(AgentRoute.Approval(id), { id: pending.approval?.id, allow }, agent.id);
      expect(await decide(false)).toEqual({ ok: true });
      await waitReply(next, t('imApprovalResolvedOnDesktopNotice'));
      await waitReply(next, freshAnswer);
      expect(await decide(true)).toMatchObject({ error: AgentError.Expired });
      expect((await read(TaskRoute.List)).tasks).toMatchObject([{ enabled: false, payload: { message: job } }]);
      expect((await read(AgentRoute.Sessions)).sessions).toMatchObject([{ id }]);
      const detail: AgentSession = await read(AgentRoute.Session(id));
      expect(detail.messages.filter(m => m.role === AgentRole.User).map(m => m.content)).toEqual([first, second, fresh]);
      expect((await request(AgentRoute.Sessions)).sessions).toEqual([]);
      expect(replies.filter(reply => reply.peer !== peer)).toHaveLength(1);
    } finally {
      await api.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000,
);
