import { afterEach, expect, test, vi } from 'vitest';

import { ASK_USER_QUESTION_TOOL_NAME } from '../../shared/cowork/constants';
import { TaskCompletionNotificationMode } from '../../shared/notifications/constants';
import { createNotifications } from './advancedNotifications';

const settings = { taskCompletionNotificationMode: TaskCompletionNotificationMode.Unfocused };
vi.mock('../services/config', () => ({ configService: { getConfig: () => ({ notificationSettings: settings }) } }));
vi.mock('./files', () => ({ t: (key: string) => key }));

afterEach(() => { vi.unstubAllGlobals(); });

test('notifications require a prior grant, honor focus and dismiss a resolved request', async () => {
  const notifications = createNotifications();
  const opened = vi.fn();
  const requestPermission = vi.fn();
  const shown: MockNotice[] = [];
  class MockNotice {
    static permission = 'default';
    static requestPermission = requestPermission;
    onclick?: () => void;
    close = vi.fn();
    constructor(readonly title: string) { shown.push(this); }
  }
  vi.stubGlobal('Notification', MockNotice);
  vi.stubGlobal('window', { focus: vi.fn() });
  vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
  notifications.bridge.onOpenSessionFromNotification(opened);
  await notifications.show('session');
  expect(shown).toHaveLength(0);
  expect(requestPermission).not.toHaveBeenCalled();
  MockNotice.permission = 'granted';
  await notifications.show('session');
  expect(shown).toHaveLength(0);
  vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
  await notifications.show('session');
  expect(shown[0].title).toBe('webCompleteTitle');
  shown[0].onclick?.();
  expect(opened).toHaveBeenCalledWith({ sessionId: 'session' });
  expect(shown[0].close).toHaveBeenCalledOnce();
  await notifications.show('session', { requestId: 'request', toolName: ASK_USER_QUESTION_TOOL_NAME });
  expect(shown[1].title).toBe('webQuestionTitle');
  notifications.close('request');
  expect(shown[1].close).toHaveBeenCalledOnce();
});
