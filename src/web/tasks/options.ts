import { DeliveryMode } from '../../scheduledTask/constants';
import type { ScheduledTaskDelivery } from '../../scheduledTask/types';
import { RETAINED_IM_PLATFORM_LIST } from '../../shared/dshEngine/hostConstants';
import { isPopoGroupDelivery, isPopoMentionUid } from '../../shared/im/popoMentions';
import { PlatformRegistry } from '../../shared/platform';

function validId(id: unknown, length: number): id is string {
  return typeof id === 'string' && id.length <= length && !!id.trim() && !/[\x00-\x1f\x7f]/.test(id);
}

export function announceDelivery(input: ScheduledTaskDelivery): ScheduledTaskDelivery | undefined {
  const { channel, to, accountId, popoAtUids } = input;
  if (input.mode !== DeliveryMode.Announce || !validId(channel, 128) || !validId(to, 2048)
    || (accountId !== undefined && !validId(accountId, 512))) return;
  const platform = PlatformRegistry.platformOfChannel(channel);
  if (!platform || !RETAINED_IM_PLATFORM_LIST.some(id => id === platform)) return;
  if (popoAtUids !== undefined && (!Array.isArray(popoAtUids) || !isPopoGroupDelivery(channel, to)
    || !popoAtUids.every(isPopoMentionUid))) return;
  return {
    mode: DeliveryMode.Announce, channel, to: to.trim(),
    ...(accountId ? { accountId: accountId.trim() } : {}),
    ...(popoAtUids?.length ? { popoAtUids: [...new Set(popoAtUids)] } : {}),
  };
}

// Node timers wrap values larger than a signed 32-bit millisecond delay.
export const MAX_TIMEOUT_SECONDS = Math.floor(0x7fffffff / 1000);

export function validTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMEOUT_SECONDS;
}

export function validWebhook(value: string): boolean {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}
