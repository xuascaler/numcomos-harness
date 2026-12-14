import { randomUUID } from 'node:crypto';

import { t } from '../../main/i18n';
import { type DshChannelStatusItem, isRetainedImPlatform } from '../../main/im/dshChannelsBridge';
import type { IMGatewayManager } from '../../main/im/imGatewayManager';
import type { IMGatewayConfig } from '../../main/im/types';
import { DshChannelState, RETAINED_IM_PLATFORM_LIST, RetainedImPlatform as Platform } from '../../shared/dshEngine/hostConstants';
import { ImMethod as Method } from './constants';

const multi = [
  [Platform.Popo, Method.AddPopoInstance, Method.SetPopoInstanceConfig, Method.DeletePopoInstance],
  [Platform.DingTalk, Method.AddDingTalkInstance, Method.SetDingTalkInstanceConfig, Method.DeleteDingTalkInstance],
  [Platform.Feishu, Method.AddFeishuInstance, Method.SetFeishuInstanceConfig, Method.DeleteFeishuInstance],
  [Platform.QQ, Method.AddQQInstance, Method.SetQQInstanceConfig, Method.DeleteQQInstance],
  [Platform.WeCom, Method.AddWecomInstance, Method.SetWecomInstanceConfig, Method.DeleteWecomInstance],
  [Platform.Telegram, Method.AddTelegramInstance, Method.SetTelegramInstanceConfig, Method.DeleteTelegramInstance],
  [Platform.Discord, Method.AddDiscordInstance, Method.SetDiscordInstanceConfig, Method.DeleteDiscordInstance],
] as const;

const invalid = () => new Error(t('imConfigIncomplete'));

export function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}

export function field(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw invalid();
  return value.trim();
}

export function platform(value: unknown) {
  if (typeof value !== 'string' || !isRetainedImPlatform(value) || value !== value.trim().toLowerCase()) {
    throw new Error(t('imUnknownPlatform'));
  }
  return value;
}

function instanceId(value: unknown) {
  const id = field(value);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw invalid();
  return id;
}

function validateFields(input: unknown) {
  if (!record(input) || (input.enabled !== undefined && typeof input.enabled !== 'boolean')
    || (input.instanceName !== undefined && typeof input.instanceName !== 'string')
    || (input.accountId !== undefined && typeof input.accountId !== 'string')
    || (input.botToken !== undefined && typeof input.botToken !== 'string')
    || (input.allowFrom !== undefined && !Array.isArray(input.allowFrom))) throw invalid();
}

export function configPatch(value: unknown): Partial<IMGatewayConfig> {
  if (!record(value)) throw invalid();
  const patch: Partial<IMGatewayConfig> = {};
  if (value.settings) {
    if (!record(value.settings)) throw invalid();
    const bindings = value.settings.platformAgentBindings;
    if (bindings !== undefined && (!record(bindings) || Object.values(bindings).some(item => typeof item !== 'string'))) {
      throw invalid();
    }
    patch.settings = value.settings;
  }
  for (const key of RETAINED_IM_PLATFORM_LIST) {
    const input = value[key];
    if (input === undefined) continue;
    if (!record(input)) throw invalid();
    if (key === Platform.Weixin) {
      validateFields(input);
      if (input.accounts !== undefined) {
        if (!Array.isArray(input.accounts)) throw invalid();
        input.accounts.forEach(validateFields);
      }
    } else {
      if (!Array.isArray(input.instances)) throw invalid();
      for (const row of input.instances) {
        validateFields(row);
        instanceId(row.instanceId);
      }
    }
    Object.assign(patch, { [key]: input });
  }
  return patch;
}

export function requestedSync(options: unknown) {
  return !record(options) || options.syncGateway !== false;
}

export function updateInstance(manager: IMGatewayManager, method: Method, args: unknown[]) {
  const actions = multi.find(([, add, set, remove]) => method === add || method === set || method === remove);
  if (!actions) throw new Error(t('imUnknownPlatform'));
  const [key, add, set, remove] = actions;
  const store = manager.getIMStore();
  if (method === add) {
    const id = randomUUID();
    const name = typeof args[0] === 'string' ? args[0].trim() : '';
    store[set](id, { instanceName: name, enabled: false });
    const instance = manager.getConfig()[key].instances.find(item => item.instanceId === id);
    return { success: true, instance };
  }
  const id = instanceId(args[0]);
  if (method === remove) {
    store[remove](id);
  } else {
    const patch = args[1];
    if (!record(patch)) throw invalid();
    validateFields(patch);
    if (patch.instanceId !== undefined && patch.instanceId !== id) throw invalid();
    manager.saveInstanceConfig(key, id, { instanceId: id }, () => store[set](id, patch));
  }
  return { success: true, sync: method === remove || requestedSync(args[2]) };
}

// The desktop gateway falls back to estimating connection state from credentials
// for legacy adapters. The Web host has DSH snapshots for every active driver.
export function liveStatus(manager: IMGatewayManager, statuses: DshChannelStatusItem[]) {
  const result = manager.getStatus(new Map(statuses.filter(s => s.platform === Platform.WeCom).map(s => [s.instanceId, s])));
  for (const [key] of multi) {
    for (const item of result[key].instances) {
      const live = statuses.find(row => row.platform === key && row.instanceId === item.instanceId);
      item.connected = live?.state === DshChannelState.Connected;
      item.startedAt = live?.startedAt ?? null;
      item.lastInboundAt = live?.lastInboundAt ?? null;
      item.lastOutboundAt = live?.lastOutboundAt ?? null;
      if ('starting' in item) item.starting = live?.state === DshChannelState.Connecting;
      if ('error' in item) item.error = live?.error ?? null;
      else if (key !== Platform.WeCom) item.lastError = live?.error ?? null;
      if ('botUsername' in item && typeof live?.botInfo?.username === 'string') item.botUsername = live.botInfo.username;
      if ('botOpenId' in item && typeof live?.botInfo?.openId === 'string') item.botOpenId = live.botInfo.openId;
    }
  }
  const weixin = statuses.filter(s => s.platform === Platform.Weixin);
  const current = weixin.find(s => s.state === DshChannelState.Connected) ?? weixin[0];
  if (current && manager.getConfig().weixin.enabled) {
    Object.assign(result.weixin, {
      connected: current.state === DshChannelState.Connected, startedAt: current.startedAt ?? null, lastError: current.error,
      lastInboundAt: Math.max(...weixin.map(s => s.lastInboundAt ?? 0)) || null,
      lastOutboundAt: Math.max(...weixin.map(s => s.lastOutboundAt ?? 0)) || null,
    });
  }
  return result;
}
