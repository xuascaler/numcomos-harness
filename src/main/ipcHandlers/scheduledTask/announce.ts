import { DeliveryMode as STDeliveryMode, PayloadKind as STPayloadKind, SessionTarget as STSessionTarget } from '../../../scheduledTask/constants';
import { AgentId } from '../../../shared/agent/constants';
import { RetainedImPlatform } from '../../../shared/dshEngine/hostConstants';
import { buildFeishuTopicConversationId, formatFeishuReplyRoute, parseFeishuReplyRoute } from '../../../shared/im/feishuTopicRoute';
import { parseTelegramGroupTopic } from '../../../shared/im/telegramTopicRoute';
import { ImPeerKind, type ParsedImConversationId, parseImConversationId, type Platform, PlatformRegistry } from '../../../shared/platform';
import type { ConversationMappingForList, ScheduledTaskHandlerDeps } from './handlers';
import { resolveConversationAgentIdFromMappings } from './helpers';

const DINGTALK_PLATFORM: Platform = 'dingtalk';
const WECOM_PLATFORM: Platform = 'wecom';
const CASE_SENSITIVE_GROUP_TARGET_PLATFORMS = new Set<Platform>([
  DINGTALK_PLATFORM,
  WECOM_PLATFORM,
]);

type AnnounceNormalizationContext = {
  platform: Platform;
  rawTo: string;
  parsedConversation: ParsedImConversationId;
};

function hasMixedCase(value: string): boolean {
  return value !== value.toLowerCase();
}

function normalizeImAnnounceDeliveryTo(
  rawTo: string,
  mappings: readonly ConversationMappingForList[],
  platform: Platform,
): string {
  if (platform === RetainedImPlatform.Feishu) {
    const route = parseFeishuReplyRoute(rawTo);
    if (route) return formatFeishuReplyRoute(route);
  }
  const parsed = parseImConversationId(rawTo);
  if (platform === RetainedImPlatform.Telegram && parseTelegramGroupTopic(parsed.peerId)) return parsed.peerId;
  let candidate: string;
  if (
    parsed.peerKind === ImPeerKind.Direct ||
    parsed.peerKind === ImPeerKind.Group ||
    parsed.peerKind === ImPeerKind.Channel
  ) {
    candidate = parsed.peerId.trim();
  } else if (CASE_SENSITIVE_GROUP_TARGET_PLATFORMS.has(platform) && !rawTo.includes(':')) {
    candidate = rawTo.trim();
  } else {
    const colonIdx = rawTo.lastIndexOf(':');
    candidate = colonIdx > 0 ? rawTo.slice(colonIdx + 1).trim() : rawTo.trim();
  }

  // Restore original mixed-case peer ID from im_session_mappings when the
  // incoming target was lowercased, without ever downgrading a mixed-case target.
  const lowerCandidate = candidate.toLowerCase();
  if (lowerCandidate && !hasMixedCase(candidate)) {
    for (const mapping of mappings) {
      const mappingParsed = parseImConversationId(mapping.imConversationId);
      const mappingPeer = mappingParsed.peerId.trim();
      if (mappingPeer.toLowerCase() === lowerCandidate && hasMixedCase(mappingPeer)) {
        return mappingPeer;
      }
    }
  }

  return candidate;
}

export function applyLocalAnnounceDeliveryNormalization(
  normalizedInput: Record<string, any>,
  deps: Pick<ScheduledTaskHandlerDeps, 'getIMGatewayManager' | 'canViewSession' | 'canUseImInstance'>,
): AnnounceNormalizationContext | null {
  const { getIMGatewayManager } = deps;
  const delivery = normalizedInput.delivery;
  if (!(delivery && delivery.mode === STDeliveryMode.Announce && delivery.channel && delivery.to)) {
    return null;
  }
  const platform = PlatformRegistry.platformOfChannel(delivery.channel);
  if (!platform) return null;
  const imStore = getIMGatewayManager()?.getIMStore();
  if (deps.canUseImInstance?.(platform, delivery.accountId) === false) throw new Error('Delivery channel is unavailable');
  const mappings = ((platform === RetainedImPlatform.Feishu && delivery.accountId
    ? imStore?.listSessionMappings(platform, delivery.accountId)
    : imStore?.listSessionMappings(platform)) ?? []).filter(m => deps.canViewSession?.(m.coworkSessionId) !== false);
  const imSettings = imStore?.getIMSettings?.();

  normalizedInput.sessionTarget = STSessionTarget.Isolated;
  if (normalizedInput.payload?.kind === STPayloadKind.SystemEvent) {
    normalizedInput.payload = {
      kind: STPayloadKind.AgentTurn,
      message: normalizedInput.payload.text || '',
    };
  }

  const rawTo: string = delivery.to;
  const parsedConversation = parseImConversationId(rawTo);
  delivery.to = normalizeImAnnounceDeliveryTo(rawTo, mappings, platform);

  const existingAgentId = typeof normalizedInput.agentId === 'string'
    ? normalizedInput.agentId.trim()
    : '';
  if (!existingAgentId || existingAgentId === AgentId.Main) {
    try {
      const topic = platform === RetainedImPlatform.Feishu ? parseFeishuReplyRoute(rawTo) : null;
      const mappingTarget = topic?.threadId ? buildFeishuTopicConversationId(topic.chatId, topic.threadId) : rawTo;
      const boundAgentId = resolveConversationAgentIdFromMappings(
        mappings,
        mappingTarget,
        parsedConversation.accountId ?? delivery.accountId,
        {
          platform,
          platformAgentBindings: imSettings?.platformAgentBindings,
        },
      );
      if (boundAgentId && boundAgentId !== AgentId.Main) {
        normalizedInput.agentId = boundAgentId;
      }
    } catch (error) {
      console.warn('[ScheduledTask] failed to resolve conversation agent binding:', error);
    }
  }

  return { platform, rawTo, parsedConversation };
}
