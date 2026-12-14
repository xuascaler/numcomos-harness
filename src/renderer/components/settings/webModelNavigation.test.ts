import { afterEach, expect, test, vi } from 'vitest';

import { LocalPage } from '../../../shared/localWeb/constants';
import { WEB_MODEL_KEY } from '../../../shared/localWeb/models';
import { type ProvidersConfig } from './modelProviderUtils';
import { applyStoredKeyReferences, listenForWebModelSettings, openWebModelSettings } from './webModelNavigation';

afterEach(() => vi.unstubAllGlobals());

function installHost(web: boolean) {
  const location = new URL(LocalPage.ModelSetup, 'http://127.0.0.1:5180');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { artifact: web ? { webWorkspace: true } : {} } }));
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: (_state: unknown, _title: string, url: string) => {
    location.href = new URL(url, location).href;
  } });
}

test('legacy link opens the same model tab once and subsequent clicks stay on the page', () => {
  installHost(true);
  const open = vi.fn();
  const dispose = listenForWebModelSettings(open);
  expect(open).toHaveBeenCalledOnce();
  expect(location.search).toBe('');
  dispose?.();
  openWebModelSettings();
  expect(open).toHaveBeenCalledOnce();
  const close = listenForWebModelSettings(open);
  openWebModelSettings();
  expect(open).toHaveBeenCalledTimes(2);
  close?.();
});

test('saved draft keys use the local references and leave the desktop configuration unchanged', () => {
  const draft: ProvidersConfig = { openai: { enabled: true, baseUrl: 'https://example.test', apiKey: 'fixture' } };
  const stored: ProvidersConfig = { openai: { ...draft.openai, apiKey: WEB_MODEL_KEY } };
  installHost(false);
  const open = vi.fn();
  expect(listenForWebModelSettings(open)).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
  applyStoredKeyReferences(draft, stored);
  expect(draft.openai.apiKey).toBe('fixture');
  installHost(true);
  applyStoredKeyReferences(draft, stored);
  expect(draft.openai.apiKey).toBe(WEB_MODEL_KEY);
});
