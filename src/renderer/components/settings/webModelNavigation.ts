import { LocalPage } from '@shared/localWeb/constants';

import type { ProvidersConfig } from './modelProviderUtils';

const OPEN_WEB_MODELS = 'lobster-web-open-model-settings';

export function isLocalWeb() {
  return !!window.electron?.artifact && 'webWorkspace' in window.electron.artifact;
}

export function openWebModelSettings() {
  window.dispatchEvent(new Event(OPEN_WEB_MODELS));
}

export function listenForWebModelSettings(open: () => void) {
  if (!isLocalWeb()) return;
  window.addEventListener(OPEN_WEB_MODELS, open);
  if (location.pathname + location.search === LocalPage.ModelSetup) {
    history.replaceState(history.state, '', location.pathname + location.hash);
    open();
  }
  return () => window.removeEventListener(OPEN_WEB_MODELS, open);
}

// Keep the editor snapshot in sync with the references returned by the local store.
export function applyStoredKeyReferences(providers: ProvidersConfig, stored?: ProvidersConfig) {
  if (!isLocalWeb()) return;
  for (const [id, item] of Object.entries(providers)) {
    item.apiKey = stored?.[id]?.apiKey ?? '';
  }
}
