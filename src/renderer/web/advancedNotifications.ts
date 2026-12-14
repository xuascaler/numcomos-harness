import {
  classifyWaitingNotificationKind, normalizeNotificationSettings, TaskCompletionNotificationMode as Mode,
  WaitingNotificationKind as Waiting,
} from '@shared/notifications/constants';

import { t } from './files';

type Open = (event: { sessionId: string }) => void;
type Decision = { requestId: string; toolName: string };

export function createNotifications() {
  let active: string | null = null;
  const listeners = new Set<Open>();
  const displayed = new Map<string, { sessionId: string; notification: Notification }>();
  const pending = new Map<string, string>();
  const close = (key: string) => {
    pending.delete(key);
    displayed.get(key)?.notification.close();
    displayed.delete(key);
  };
  const closeSession = (id: string) => {
    for (const [key, session] of pending) if (session === id) close(key);
    for (const [key, item] of displayed) if (item.sessionId === id) close(key);
  };
  const focused = () => !document.hidden && document.hasFocus();
  async function show(sessionId: string, request?: Decision) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const key = request?.requestId ?? sessionId;
    if (pending.has(key) || displayed.has(key)) return;
    pending.set(key, sessionId);
    try {
      const { configService } = await import('../services/config');
      if (!pending.has(key)) return;
      const prefs = normalizeNotificationSettings(configService.getConfig().notificationSettings);
      const mode = prefs.taskCompletionNotificationMode;
      const question = request && classifyWaitingNotificationKind(request.toolName) === Waiting.Question;
      if (request) {
        if ((active === sessionId && focused()) || !(question ? prefs.questionNotificationsEnabled : prefs.permissionNotificationsEnabled)) return;
      } else if (mode === Mode.Off || (mode === Mode.Unfocused && focused())) return;
      const title = t(request ? question ? 'webQuestionTitle' : 'webPermissionTitle' : 'webCompleteTitle');
      const notification = new Notification(title, {
        body: t(request ? question ? 'webQuestionBody' : 'webPermissionBody' : 'webCompleteBody'),
        tag: 'lobster-' + key,
      });
      displayed.set(key, { sessionId, notification });
      notification.onclick = () => {
        window.focus();
        for (const listener of listeners) listener({ sessionId });
        close(key);
      };
      notification.onclose = () => {
        if (displayed.get(key)?.notification === notification) displayed.delete(key);
      };
    } catch { /* Notification support and grants can change while the page is open. */ }
    finally { pending.delete(key); }
  }
  return {
    show, close,
    bridge: {
      onOpenSessionFromNotification(listener: Open) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      async notifyOpenSessionFromNotificationReady() { return { success: true }; },
      async markSessionViewed(id: string) {
        if (focused()) closeSession(id);
        return { success: true };
      },
      async setActiveSession(id: string | null) {
        active = id;
        if (active && focused()) closeSession(active);
        return { success: true };
      },
    },
    onFocus() { if (active) closeSession(active); },
  };
}

export const notices = createNotifications();

export function browserPreferences() {
  const sleepKey = 'lobster.web.preventSleep';
  const quitKey = 'lobster.web.quitConfirmation';
  const enabled = (key: string) => localStorage.getItem(key) === '1';
  let lock: WakeLockSentinel | undefined;
  let acquiring = false;
  async function acquire() {
    if (acquiring || document.hidden || lock || !enabled(sleepKey) || !navigator.wakeLock) return;
    acquiring = true;
    try {
      const next = await navigator.wakeLock.request('screen');
      if (!enabled(sleepKey) || document.hidden) return void await next.release();
      lock = next;
      next.addEventListener('release', () => { if (lock === next) lock = undefined; }, { once: true });
    } finally { acquiring = false; }
  }
  const restore = () => { void acquire().catch(() => {}); };
  document.addEventListener('visibilitychange', restore);
  window.addEventListener('focus', notices.onFocus);
  window.addEventListener('beforeunload', event => {
    if (!enabled(quitKey)) return;
    event.preventDefault();
    event.returnValue = true;
  });
  restore();
  return {
    preventSleep: {
      async get() { return { enabled: enabled(sleepKey) }; },
      async set(next: boolean) {
        if (next && !navigator.wakeLock) return { success: false };
        localStorage.setItem(sleepKey, next ? '1' : '0');
        try {
          if (next) await acquire();
          else await lock?.release();
          return { success: true };
        } catch {
          localStorage.removeItem(sleepKey);
          return { success: false };
        }
      },
    },
    quitConfirmation: {
      async get() { return { enabled: enabled(quitKey) }; },
      async set(next: boolean) {
        localStorage.setItem(quitKey, next ? '1' : '0');
        return { success: true };
      },
    },
  };
}
