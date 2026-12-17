import { AppUpdateStatus } from '@shared/appUpdate/constants';
import { emptyImageCreationCatalog } from '@shared/imageCreation/constants';
import { MediaType } from '@shared/media/defaultPolicy';
import { emptyPptCatalog } from '@shared/pptCreation/constants';

import { browserPreferences } from './advancedNotifications';
import { agents } from './agents';
import { cowork, dshHost, modelSession } from './coworkBridge';
import { decisionModel } from './decision';
import { serverHistory } from './enterpriseHistory';
import { enterprise as server } from './enterpriseHost';
import { im, imInstallers } from './im';
import { kits } from './kits';
import { mcp } from './mcp';
import { createMessageSpeech } from './messageSpeech';
import { modelRequests } from './modelRequests';
import { getWebModel, loadWebConfig, webStore } from './modelStore';
import { scheduledTasks } from './scheduledTasks';
import { skills } from './skills';
import { recordLocally } from './voiceInput';
import { createWorkspaceBridge } from './workspace';

const unsubscribe = () => () => {};
const unavailable = async () => ({ success: false });
const disabled = { get: async () => ({ enabled: false }), set: unavailable };
const inactiveLogin = { status: async () => ({ loggedIn: false }), onDeviceCode: unsubscribe };
const enterprise = {
  disableUpdate: true,
  ui: { login: 'hide', 'settings.remoteDevices': 'hide', 'settings.account': 'hide', 'settings.computerUse': 'hide',
    'settings.desktopCompanion': 'hide', 'settings.cloudSync': 'hide', 'settings.plugins': 'hide',
    'settings.coworkDreaming': 'hide' },
};
export async function installBrowserBridge() {
  const bridge = {
    platform: 'web',
    store: webStore,
    ...modelRequests,
    asr: { recordLocally },
    ...createWorkspaceBridge(),
    agents,
    openclaw: { session: modelSession, dataMigration: { onProgress: unsubscribe, getLastRestoreResult: unavailable, backup: unavailable, pickRestoreArchive: unavailable } },
    desktopCompanion: { onChanged: unsubscribe, getState: async () => null },
    pptCreation: { getCatalog: async () => emptyPptCatalog() },
    imageCreation: { getCatalog: async () => emptyImageCreationCatalog() },
    messageSpeech: createMessageSpeech(),
    migrationV2: { getReport: async () => null },
    activity: { getSlot: unavailable, getContext: unavailable },
    modelContextWindows: { get: async () => ({}) },
    accountMenuMore: { get: async () => ({ items: [] }) },
    media: {
      getPreferences: unavailable,
      async getModels(type: MediaType) {
        const image = getWebModel()?.media?.image;
        return { success: true, models: type === MediaType.Image && image ? [{
          modelId: image.model, displayName: image.model, provider: image.provider || new URL(image.baseUrl).host,
          mediaType: type, generationTimeout: 180, pricing: {},
        }] : [] };
      },
    },
    decisionModel,

    scheduledTasks, im, ...imInstallers,
    skills, dshHost,
    kits,
    mcp,
    autoLaunch: disabled, ...browserPreferences(),
    openaiCodexOAuth: inactiveLogin, xaiOAuth: inactiveLogin,
    remote: { onChanged: unsubscribe },
    cowork: server ? { ...cowork, ...serverHistory(server) } : cowork,
    enterprise: { getConfig: async () => ({ success: true, config: enterprise }) },
    enterpriseAccount: { onContextInvalidated: unsubscribe },
    auth: {
      getClientBannerSnapshot: unavailable,
      getModels: async () => ({ success: true, models: [] }),
      getPricingCatalog: async () => ({ success: true, textModels: [] }),
      getPendingCallback: async () => null, getUser: unavailable, getAccessToken: async () => null,
      onCallback: unsubscribe, onSessionChanged: unsubscribe, onLifecycleEvent: unsubscribe, onQuotaChanged: unsubscribe,
    },
    clipboard: {
      writeText: async (text: string) => { await navigator.clipboard.writeText(text); return { success: true }; },
      readText: () => navigator.clipboard.readText(),
    },
    ipcRenderer: { on: unsubscribe },
    window: { onStateChanged: unsubscribe, isMaximized: async () => false },
    githubCopilot: { onTokenUpdated: unsubscribe },
    networkStatus: { send: () => {} },
    appUpdate: { getState: async () => ({ status: AppUpdateStatus.Idle }), onStateChanged: unsubscribe },
    appInfo: {
      getVersion: async () => __LOCAL_VERSION__,
      getSystemLocale: async () => navigator.language, relaunch: () => location.reload(),
    },
  };
  Object.defineProperty(window, 'electron', { value: bridge });
  await loadWebConfig();
}

declare const __LOCAL_VERSION__: string;
