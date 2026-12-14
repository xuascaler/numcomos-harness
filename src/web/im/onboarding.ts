import { t } from '../../main/i18n';
import type { IMGatewayManager } from '../../main/im/imGatewayManager';
import { ImMethod as Method } from './constants';
import { field } from './settings';

// Only accept tokens issued by this service. Do not use arbitrary browser input
// as a device code, and do not persist QR credentials before the user confirms.
export function createOnboarding(manager: IMGatewayManager, sync: () => Promise<void>) {
  const login = new Map<Method, { token: string; expires: number }>();
  function expectToken(method: Method, value: unknown) {
    const attempt = login.get(method);
    if (!attempt || attempt.expires <= Date.now() || attempt.token !== value) throw new Error(t('imConfigIncomplete'));
    return attempt.token;
  }

  return async (method: Method, args: unknown[]) => {
    switch (method) {
      case Method.WeixinQrLoginStart:
        return { success: true, ...await manager.weixinQrLoginStart() };
      case Method.WeixinQrLoginWait: {
        const result = await manager.weixinQrLoginWait(typeof args[0] === 'string' ? args[0] : undefined);
        if (result.connected || result.alreadyConnected) await sync();
        return { success: true, ...result };
      }
      case Method.PopoQrLoginStart: {
        const qr = manager.popoQrLoginStart();
        login.set(Method.PopoQrLoginPoll, { token: qr.taskToken, expires: Date.now() + qr.timeoutMs });
        return { success: true, ...qr };
      }
      case Method.PopoQrLoginPoll: {
        const token = expectToken(method, args[0]);
        const result = await manager.popoQrLoginPoll(token);
        expectToken(method, token);
        if (result.success) login.delete(method);
        return result;
      }
      case Method.FeishuInstallQrCode:
      case Method.DingTalkInstallQrCode: {
        const feishu = method === Method.FeishuInstallQrCode;
        const target = feishu ? Method.FeishuInstallPoll : Method.DingTalkInstallPoll;
        login.delete(target);
        const qr = feishu ? await manager.startFeishuInstallQrcode(args[0] === true)
          : await manager.startDingTalkInstallQrcode();
        login.set(target, { token: qr.deviceCode, expires: Date.now() + 1000 * qr.expireIn });
        return { success: true, ...qr };
      }
      case Method.FeishuInstallPoll:
      case Method.DingTalkInstallPoll: {
        const code = expectToken(method, args[0]);
        const result = method === Method.FeishuInstallPoll ? await manager.pollFeishuInstall(code)
          : await manager.pollDingTalkInstall(code);
        expectToken(method, code);
        if (result.done) login.delete(method);
        return { success: !result.error, ...result };
      }
      case Method.FeishuInstallVerify:
        return manager.verifyFeishuCredentials(field(args[0]), field(args[1]));
      case Method.DingTalkInstallVerify:
        return manager.verifyDingTalkCredentials(field(args[0]), field(args[1]));
      case Method.NimQrLoginStart:
      case Method.NimQrLoginPoll:
        return { success: false, status: 'failed', error: t('imUnknownPlatform') };
    }
  };
}
