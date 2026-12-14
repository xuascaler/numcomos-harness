import { IM_ROUTE, ImMethod } from '../../web/im/constants';
import { apiJson, postJson } from './api';

type Desktop = Window['electron'];
type StatusListener = Parameters<Desktop['im']['onStatusChange']>[0];
const listeners = new Set<StatusListener>();
let timer: ReturnType<typeof setInterval> | undefined;
let refreshing = false;
const REFRESH_MS = 5000;

// Only register the operations in the shared channel contract. Credentials
// stay with the settings form and local backend, never in URLs or web storage.
function rpc<T>(method: ImMethod) {
  return (...args: unknown[]) => apiJson<T>(IM_ROUTE, postJson({ method, args }));
}

async function pollStatus() {
  if (refreshing || document.hidden) return;
  refreshing = true;
  try {
    const { status, success } = await im.getStatus();
    if (success && status) for (const notify of listeners) notify(status);
  } catch {
    // Recover on the next tick if the local service is restarting.
  } finally {
    refreshing = false;
  }
}

export const im: Desktop['im'] = {
  getConfig: rpc(ImMethod.GetConfig),
  setConfig: rpc(ImMethod.SetConfig),
  syncConfig: rpc(ImMethod.SyncConfig),
  startGateway: rpc(ImMethod.StartGateway),
  stopGateway: rpc(ImMethod.StopGateway),
  testGateway: rpc(ImMethod.TestGateway),
  getStatus: rpc(ImMethod.GetStatus),
  getLocalIp: rpc(ImMethod.GetLocalIp),
  getOpenClawConfigSchema: rpc(ImMethod.GetOpenClawConfigSchema),
  weixinQrLoginStart: rpc(ImMethod.WeixinQrLoginStart),
  weixinQrLoginWait: rpc(ImMethod.WeixinQrLoginWait),
  popoQrLoginStart: rpc(ImMethod.PopoQrLoginStart),
  popoQrLoginPoll: rpc(ImMethod.PopoQrLoginPoll),
  nimQrLoginStart: rpc(ImMethod.NimQrLoginStart),
  nimQrLoginPoll: rpc(ImMethod.NimQrLoginPoll),
  listPairingRequests: rpc(ImMethod.ListPairingRequests),
  approvePairingCode: rpc(ImMethod.ApprovePairingCode),
  rejectPairingRequest: rpc(ImMethod.RejectPairingRequest),
  addPopoInstance: rpc(ImMethod.AddPopoInstance),
  deletePopoInstance: rpc(ImMethod.DeletePopoInstance),
  setPopoInstanceConfig: rpc(ImMethod.SetPopoInstanceConfig),
  addNimInstance: rpc(ImMethod.AddNimInstance),
  deleteNimInstance: rpc(ImMethod.DeleteNimInstance),
  setNimInstanceConfig: rpc(ImMethod.SetNimInstanceConfig),
  addQQInstance: rpc(ImMethod.AddQQInstance),
  deleteQQInstance: rpc(ImMethod.DeleteQQInstance),
  setQQInstanceConfig: rpc(ImMethod.SetQQInstanceConfig),
  addFeishuInstance: rpc(ImMethod.AddFeishuInstance),
  deleteFeishuInstance: rpc(ImMethod.DeleteFeishuInstance),
  setFeishuInstanceConfig: rpc(ImMethod.SetFeishuInstanceConfig),
  addDingTalkInstance: rpc(ImMethod.AddDingTalkInstance),
  deleteDingTalkInstance: rpc(ImMethod.DeleteDingTalkInstance),
  setDingTalkInstanceConfig: rpc(ImMethod.SetDingTalkInstanceConfig),
  addEmailInstance: rpc(ImMethod.AddEmailInstance),
  deleteEmailInstance: rpc(ImMethod.DeleteEmailInstance),
  setEmailInstanceConfig: rpc(ImMethod.SetEmailInstanceConfig),
  addWecomInstance: rpc(ImMethod.AddWecomInstance),
  deleteWecomInstance: rpc(ImMethod.DeleteWecomInstance),
  setWecomInstanceConfig: rpc(ImMethod.SetWecomInstanceConfig),
  addTelegramInstance: rpc(ImMethod.AddTelegramInstance),
  deleteTelegramInstance: rpc(ImMethod.DeleteTelegramInstance),
  setTelegramInstanceConfig: rpc(ImMethod.SetTelegramInstanceConfig),
  addDiscordInstance: rpc(ImMethod.AddDiscordInstance),
  deleteDiscordInstance: rpc(ImMethod.DeleteDiscordInstance),
  setDiscordInstanceConfig: rpc(ImMethod.SetDiscordInstanceConfig),
  onStatusChange(notify) {
    listeners.add(notify);
    timer ??= setInterval(pollStatus, REFRESH_MS);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  },
  // Incoming messages establish reply routes on the server. Do not copy
  // private messages to browser console subscribers.
  onMessageReceived: () => () => {},
};

export const imInstallers: Pick<Desktop, 'feishu' | 'dingtalk'> = {
  feishu: { install: {
    qrcode: rpc(ImMethod.FeishuInstallQrCode),
    poll: rpc(ImMethod.FeishuInstallPoll),
    verify: rpc(ImMethod.FeishuInstallVerify),
  } },
  dingtalk: { install: {
    qrcode: rpc(ImMethod.DingTalkInstallQrCode),
    poll: rpc(ImMethod.DingTalkInstallPoll),
    verify: rpc(ImMethod.DingTalkInstallVerify),
  } },
};

export const channelOptions: Pick<Desktop['scheduledTasks'], 'listChannels' | 'listChannelConversations'> = {
  listChannels: rpc(ImMethod.ListChannels),
  listChannelConversations: rpc(ImMethod.ListChannelConversations),
};
