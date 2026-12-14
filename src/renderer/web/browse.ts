import {
  BrowserDisplayMode,
  type BrowserWebAccessConfig,
  normalizeBrowserWebAccessConfig,
} from '../../shared/browserWebAccess/constants';
import { BROWSER_CONFIG_ROUTE } from '../../web/browse/constants';
import { apiJson, postJson } from './api';

/** The web service never connects to a personal browser or imports its saved credentials. */
export async function loadBrowserPreferences(): Promise<BrowserWebAccessConfig> {
  const settings = await apiJson<Partial<BrowserWebAccessConfig>>(BROWSER_CONFIG_ROUTE).catch(() => null);
  return normalizeBrowserWebAccessConfig({
    displayMode: BrowserDisplayMode.External,
    blockedHostnames: settings?.blockedHostnames,
  });
}

export async function saveBrowserPreferences(next?: BrowserWebAccessConfig, previous?: BrowserWebAccessConfig) {
  if (!next || JSON.stringify(next.blockedHostnames) === JSON.stringify(previous?.blockedHostnames ?? [])) return;
  await apiJson(BROWSER_CONFIG_ROUTE, postJson({ blockedHostnames: next.blockedHostnames }));
}
