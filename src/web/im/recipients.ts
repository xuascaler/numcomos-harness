import { randomUUID } from 'node:crypto';

import { t } from '../../main/i18n';
import { type DshChannelInstanceConfig, isRetainedImPlatform } from '../../main/im/dshChannelsBridge';
import { parseDshImInboundEvent } from '../../main/im/dshImInboundHandler';
import { buildMappingPlatform, groupConversationId, readFeishuThread } from '../../main/im/imConversationRoute';
import type { IMStore } from '../../main/im/imStore';
import {
  dedupeConversationMappings, filterConversationMappingsForSelectedAccount,
  scheduledTaskChannelsForConfig,
} from '../../main/ipcHandlers/scheduledTask/helpers';
import type { ScheduledTaskConversationOption } from '../../scheduledTask/types';
import { RetainedImPlatform as Platform } from '../../shared/dshEngine/hostConstants';
import { DEFAULT_IM_INSTANCE_ID } from '../../shared/im/agentBinding';
import { buildFeishuTopicConversationId, formatFeishuReplyRoute } from '../../shared/im/feishuTopicRoute';
import { legacyWeixinAccountId } from '../../shared/im/weixin';
import { imConversationDisplayName, ImPeerKind, parseImConversationId, PlatformRegistry } from '../../shared/platform';

export function enabledInstance(instances: DshChannelInstanceConfig[], channel: string, accountId?: string) {
  const platform = PlatformRegistry.platformOfChannel(channel) ?? channel;
  const enabled = instances.filter(item => item.enabled && item.platform === platform);
  const requested = platform === Platform.Weixin && accountId ? legacyWeixinAccountId(accountId) : accountId;
  if (accountId && !requested) return;
  const exact = enabled.find(item => item.instanceId === (requested || DEFAULT_IM_INSTANCE_ID));
  if (exact) return exact;
  if (platform === Platform.Weixin) {
    return requested ? enabled.find(item => item.config.legacyAccountId === requested) : undefined;
  }
  // Old desktop tasks use the first eight characters of a bot UUID.
  const matches = requested && requested !== DEFAULT_IM_INSTANCE_ID
    ? enabled.filter(item => item.instanceId.toLowerCase().startsWith(requested.toLowerCase())) : enabled;
  return matches.length === 1 ? matches[0] : undefined;
}

export function channelOptions(store: IMStore, instances: DshChannelInstanceConfig[]) {
  const options = scheduledTaskChannelsForConfig({ ...store.getConfig() })
    .filter(entry => enabledInstance(instances, entry.value, entry.accountId));
  // The primary Weixin login keeps the desktop default account, even after
  // another scan adds secondary iLink accounts.
  for (const item of instances) {
    if (item.platform === Platform.Weixin && item.instanceId !== DEFAULT_IM_INSTANCE_ID) {
      options.push({
        value: PlatformRegistry.channelOf(item.platform), accountId: item.instanceId, filterAccountId: item.instanceId,
        label: String(item.config.accountId || item.instanceId),
      });
    }
  }
  return options;
}

// Scheduled delivery can discover a recipient even when the event is a command
// with no Cowork turn. The inbound router replaces the provisional mapping on first use.
export function rememberRecipient(store: IMStore, instances: DshChannelInstanceConfig[], payload: unknown) {
  const event = parseDshImInboundEvent(payload);
  if (!event || !isRetainedImPlatform(event.platform)) return;
  const instance = instances.find(item => item.enabled && item.platform === event.platform && item.instanceId === event.instanceId);
  if (!instance || event.agentId !== instance.agentId) return;
  const { chatId, agentId } = event;
  const { platform, instanceId } = instance;
  const scope = buildMappingPlatform(platform, instanceId);
  const topic = readFeishuThread(event);
  if (topic && !topic.replyToMessageId) return;
  const key = topic ? buildFeishuTopicConversationId(chatId, topic.threadId)
    : groupConversationId(event) ?? (platform === Platform.Weixin ? chatId : ImPeerKind.Direct + ':' + chatId);
  // The QQ driver distinguishes its group API from private messaging by prefix.
  const to = topic ? formatFeishuReplyRoute({ chatId, threadId: topic.threadId, replyToMessageId: topic.replyToMessageId })
    : platform === Platform.QQ ? key : chatId;
  if (store.getSessionMapping(key, scope, agentId)) store.updateSessionLastActive(key, scope, agentId);
  else store.createSessionMapping(key, scope, randomUUID(), agentId);
  if (!topic || !store.getConversationReplyRoute(scope, key)) {
    store.setConversationReplyRoute(scope, key, { channel: PlatformRegistry.channelOf(platform), accountId: instanceId, to });
  }
  return { event, instance };
}

export function conversations(
  store: IMStore, instance: DshChannelInstanceConfig | undefined,
): ScheduledTaskConversationOption[] {
  if (!instance) return [];
  const { platform, instanceId } = instance;
  const scope = buildMappingPlatform(platform, instanceId);
  const selector = instanceId === DEFAULT_IM_INSTANCE_ID ? undefined : instanceId;
  const rows = store.listSessionMappings(platform, selector).filter(item => item.platform === scope);
  const filtered = filterConversationMappingsForSelectedAccount(rows, platform, selector, store.getIMSettings().platformAgentBindings);
  return dedupeConversationMappings(filtered, platform).flatMap(item => {
    const route = store.getConversationReplyRoute(scope, item.imConversationId);
    if (!route?.to || route.accountId !== instanceId) return [];
    return [{
      conversationId: route.to,
      platform: item.platform,
      coworkSessionId: item.coworkSessionId,
      lastActiveAt: item.lastActiveAt,
      peerKind: parseImConversationId(item.imConversationId).peerKind ?? ImPeerKind.Direct,
      displayName: imConversationDisplayName(item.imConversationId),
    }];
  });
}

export function requireEnabled(instances: DshChannelInstanceConfig[], channel: string, accountId?: string) {
  const instance = enabledInstance(instances, channel, accountId);
  if (!instance) throw new Error(t('imChannelNotEnabled'));
  return instance;
}
