import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, test, vi } from 'vitest';

import type { DshChannelInstanceConfig } from '../../main/im/dshChannelsBridge';
import type { DshBridgeChannelEventHandler } from '../../main/libs/dsh/dshHostManager';
import type { DshHttpRequester } from '../../main/libs/dsh/dshTypertClient';
import {
  DSH_CHANNELS_READY_EVENT, DSH_POPO_PAIRING_EVENT, DshChannelsAction as Action,
  DshChannelState, RetainedImPlatform as Platform,
} from '../../shared/dshEngine/hostConstants';
import { PlatformRegistry } from '../../shared/platform';
import { createImApi, type WebImOptions } from './api';
import { IM_ROUTE, ImMethod as Method } from './constants';

const requester = vi.hoisted(() => vi.fn<DshHttpRequester>());
vi.mock('../../main/libs/dsh/dshTypertClient', async importOriginal => ({
  ...await importOriginal<typeof import('../../main/libs/dsh/dshTypertClient')>(),
  defaultHttpRequester: requester,
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0)) await done();
  vi.unstubAllGlobals();
  requester.mockReset();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'web-im-'));
  let handler: DshBridgeChannelEventHandler | null = null;
  let ready = false;
  const start = vi.fn(async () => { ready = true; });
  const host: WebImOptions['host'] = {
    getStatus: vi.fn(), isReady: () => ready,
    getClient: () => ({ getOrigin: () => 'http://127.0.0.1:1234' }) as ReturnType<WebImOptions['host']['getClient']>,
    setChannelEventHandler: cb => { handler = cb; },
  };
  const create = () => createImApi({ dataDir, start, host, channelsBundleDir: dataDir, cwd: id => join(dataDir, id) });
  let api = create();
  cleanup.push(async () => { await api.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const rpc = async (method: Method, ...args: unknown[]) => (await api.handle(new Request('http://localhost' + IM_ROUTE, {
    method: 'POST', body: JSON.stringify({ method, args }),
  }))).json();
  let active: DshChannelInstanceConfig[] = [];
  const sent: Record<string, unknown>[] = [];
  requester.mockImplementation(async (_, options) => {
    const { action, payload } = JSON.parse(String(options.body));
    if (action === Action.SyncInstances) active = payload.instances;
    if (action === Action.Send) sent.push(payload);
    const statuses = active.map(i => ({ platform: i.platform, instanceId: i.instanceId, state: DshChannelState.Connected }));
    const result = { statuses, errors: [] as string[], started: [] as string[], stopped: [] as string[], delivered: true };
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result }) };
  });
  return {
    start, rpc, sent, inbound: (input: Record<string, unknown>) => handler!(input),
    send: (platform: string, instanceId: string | undefined, chatId: string) =>
      api.channelsBridge.sendProactiveMessage({ platform, instanceId, chatId, text: 'Scheduled result' }),
    reopen: async () => { await api.close(); ready = false; api = create(); },
  };
}

test('disabled and staged instances stay offline until sync, and deletion invalidates delivery', async () => {
  const { rpc, send, start, inbound, sent } = fixture();
  expect(await rpc(Method.ListChannels)).toEqual({ success: true, channels: [] });
  const { instance } = await rpc(Method.AddTelegramInstance, 'Alerts');
  const id = instance.instanceId;
  expect(instance.enabled).toBe(false);
  expect((await rpc(Method.SetTelegramInstanceConfig, id, { instanceId: 'other' })).success).toBe(false);
  expect((await rpc(Method.SetTelegramInstanceConfig, id, {
    botToken: 'fixture', enabled: true,
  }, { syncGateway: false })).success).toBe(true);
  expect(start).not.toHaveBeenCalled();
  expect((await rpc(Method.GetStatus)).status.telegram.instances[0].connected).toBe(false);
  expect((await rpc(Method.SyncConfig)).success).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
  expect((await rpc(Method.GetStatus)).status.telegram.instances[0].connected).toBe(true);
  expect(inbound({ type: DSH_CHANNELS_READY_EVENT })).toMatchObject({ instances: [{ instanceId: id, config: { requireHostRouting: true } }] });
  const { channels } = await rpc(Method.ListChannels);
  expect(channels).toMatchObject([{ accountId: id.slice(0, 8), label: 'Alerts' }]);
  await send(channels[0].value, channels[0].accountId, 'A99');
  expect(sent).toMatchObject([{ instanceId: id, chatId: 'A99', text: 'Scheduled result' }]);
  expect(await rpc(Method.DeleteTelegramInstance, id)).toEqual({ success: true });
  await expect(send(channels[0].value, channels[0].accountId, 'A99')).rejects.toThrow();
  expect(sent).toHaveLength(1);
});

test('a malformed account never changes settings and secondary Weixin logins have distinct routes', async () => {
  const { rpc, inbound, sent, send } = fixture();
  const channel = PlatformRegistry.channelOf(Platform.Weixin);
  expect((await rpc(Method.SetConfig, { weixin: { enabled: true, accountId: 123 } })).success).toBe(false);
  expect((await rpc(Method.GetConfig)).config.weixin.enabled).toBe(false);
  const weixin = {
    enabled: true, accountId: 'First', botToken: 'fixture',
    accounts: [{ accountId: 'Other', botToken: 'another' }],
  };
  await rpc(Method.SetConfig, { weixin });
  expect((await rpc(Method.ListChannels)).channels).toMatchObject([{ value: channel }, { value: channel, accountId: 'other' }]);
  const input = { type: 'inbound', platform: Platform.Weixin, instanceId: 'other', text: 'Hello', chatId: 'SeConD' };
  expect(inbound(input)).toMatchObject({ handled: true });
  expect((await rpc(Method.ListChannelConversations, channel)).conversations).toEqual([]);
  expect((await rpc(Method.ListChannelConversations, channel, 'other')).conversations).toMatchObject([{ conversationId: input.chatId }]);
  await send(channel, 'Other', input.chatId);
  expect(sent).toMatchObject([{ instanceId: 'other', chatId: input.chatId }]);
  await expect(send(channel, 'absent', input.chatId)).rejects.toThrow();
});

test('inbound recipients stay scoped to the selected bot and topic routes survive restart', async () => {
  const { rpc, inbound, reopen, send, sent } = fixture();
  const platform = Platform.Feishu;
  const channel = PlatformRegistry.channelOf(platform);
  const a = (await rpc(Method.AddFeishuInstance, 'A')).instance;
  const b = (await rpc(Method.AddFeishuInstance, 'B')).instance;
  expect((await rpc(Method.SetConfig, {
    feishu: { instances: [a, b].map(item => ({ ...item, enabled: true })) },
  })).success).toBe(true);
  const event = { type: 'inbound', platform, instanceId: a.instanceId, chatId: 'oc_CaseSensitive', text: 'Hello', chatType: 'group',
    replyContext: { threadId: 'tX', rootMessageId: 'om_Root' } };
  expect(inbound(event)).toMatchObject({ handled: true });
  expect(inbound(event)).toMatchObject({ handled: true });
  expect(sent).toHaveLength(0);
  await reopen();
  const list = async (id: string) => (await rpc(Method.ListChannelConversations, channel, id.slice(0, 8))).conversations;
  expect(await list(b.instanceId)).toEqual([]);
  const options = await list(a.instanceId);
  expect(options).toHaveLength(1);
  await expect(send(channel, undefined, options[0].conversationId)).rejects.toThrow();
  await send(channel, a.instanceId.slice(0, 8), options[0].conversationId);
  expect(sent).toMatchObject([{ instanceId: a.instanceId, chatId: event.chatId,
    replyContext: { replyInThread: true, replyToMessageId: 'om_Root' } }]);
});

test('POPO approvals are scoped to configured pairing instances and QR polling rejects unknown tokens', async () => {
  const { rpc, inbound } = fixture();
  const { instance } = await rpc(Method.AddPopoInstance, 'Bot');
  const id = instance.instanceId;
  const platform = Platform.Popo + ':' + id;
  await rpc(Method.SetPopoInstanceConfig, id, { enabled: true, dmPolicy: 'pairing' });
  const event = { type: DSH_POPO_PAIRING_EVENT, instanceId: id, senderId: 'test' };
  expect(inbound(event)).toMatchObject({ approved: false });
  const { requests } = await rpc(Method.ListPairingRequests, platform);
  expect(requests).toHaveLength(1);
  expect((await rpc(Method.ApprovePairingCode, platform, requests[0].code)).success).toBe(true);
  expect(inbound(event)).toMatchObject({ approved: true });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const method of [Method.PopoQrLoginPoll, Method.FeishuInstallPoll, Method.DingTalkInstallPoll]) {
    expect((await rpc(method, 'bogus')).success).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
});
