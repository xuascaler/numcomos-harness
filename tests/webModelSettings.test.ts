import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { normalizeProvidersForSettingsSave } from '../src/renderer/components/settings/modelSettingsPersistence';
import { CONFIG_KEYS } from '../src/renderer/config';
import { configService } from '../src/renderer/services/config';
import { getWebModel, loadWebConfig, refreshWebModel, webStore } from '../src/renderer/web/modelStore';
import { WEB_MODEL_KEY, WebModelStorage } from '../src/shared/localWeb/models';
import { ApiFormat, OpenAIApiMode, OpenClawApi, ProviderAuthType, ProviderName } from '../src/shared/providers';
import { buildWebProviders, initialConfig, isConfigured, isModelRef, publicModelConfig, resolveWebApiKey, updateConfig, verifyWebStoragePassword } from '../src/web/agent/config';
import { AgentRoute } from '../src/web/agent/constants';

const model = 'vendor/same';
const apiKey = 'secret-fixture';
const baseUrl = 'https://example.invalid/v1';
const provider = { baseUrl, apiKey, enabled: true, apiFormat: ApiFormat.OpenAI,
  openaiApiMode: OpenAIApiMode.ChatCompletions, models: [{ id: model, name: 'User-selected model' }] };
const storagePassword = 'only-a-test-password';

test('empty encrypted profile, disabled endpoints and media bindings survive independent saves and restart', ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'web-models-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  let config = updateConfig({ storagePassword }, undefined, directory);
  expect(isConfigured(config)).toBe(false);
  expect(verifyWebStoragePassword(config, storagePassword)).toBe(true);
  expect(verifyWebStoragePassword(config, 'wrong-pass')).toBe(false);
  expect(verifyWebStoragePassword(initialConfig(directory), storagePassword)).toBe(false);
  config = updateConfig({ unlockPassword: storagePassword }, initialConfig(directory), directory);
  expect(config.storage).toBe(WebModelStorage.Unlocked);
  config = updateConfig({ providers: { custom_0: provider }, model, defaultProvider: 'custom_0' }, config);
  config = updateConfig({ media: {
    image: { model: 'img', provider: 'custom_0' }, voice: { model: 'asr', baseUrl, apiKey },
  } }, config);
  const off = { ...provider, apiKey: WEB_MODEL_KEY, enabled: false };
  config = updateConfig({ providers: { custom_0: off } }, config);
  expect(isConfigured(config)).toBe(false);
  expect(isModelRef(config, 'custom_0/' + model)).toBe(false);
  expect(buildWebProviders(config, []).providers).toEqual([]);
  expect(config.media?.image).toBeUndefined();
  expect(config.media?.voice?.apiKey).toBe(apiKey);
  config = updateConfig({ unlockPassword: storagePassword }, initialConfig(directory), directory);
  expect(publicModelConfig(config).providers?.custom_0).toMatchObject({ hasKey: true, enabled: false });
  expect(resolveWebApiKey(config, 'custom_0', off)).toBe(apiKey);
  expect(resolveWebApiKey(config, 'custom_0', { ...off, baseUrl: baseUrl + '/other' })).toBe('');
  expect(resolveWebApiKey(config, 'custom_1', off)).toBe('');
  expect(resolveWebApiKey(config, 'custom_0', { ...off, codingPlanEnabled: true })).toBe('');
  config = updateConfig({ providers: { custom_0: { ...off, enabled: true } }, model, defaultProvider: 'custom_0' }, config);
  expect(config.media?.image?.apiKey).toBe(apiKey);
  expect(JSON.stringify(publicModelConfig(config))).not.toContain(apiKey);
  config = updateConfig({ providers: {} }, config);
  expect(config.media?.image).toBeUndefined();
  expect(config.disabledMedia?.image).toBeUndefined();
  expect(config.media?.voice?.apiKey).toBe(apiKey);
});

test('original provider settings round trip through the web store without saving hydrated presets', async () => {
  let current = updateConfig({ providers: { openai: provider }, model, defaultProvider: ProviderName.OpenAI });
  const storage = vi.fn();
  const requests: string[] = [];
  const desktop = new EventTarget();
  vi.stubGlobal('window', Object.assign(desktop, { electron: { store: webStore } }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: storage, removeItem: vi.fn() });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === AgentRoute.Sessions || (url === AgentRoute.Config && !init.body)) return Response.json(publicModelConfig(current));
    if (url !== AgentRoute.Config) return Response.json({});
    requests.push(String(init.body));
    current = updateConfig(JSON.parse(String(init.body)), current);
    return Response.json({ ok: true, config: publicModelConfig(current) });
  });
  try {
    const load = async () => {
      await loadWebConfig();
      await configService.init();
      return configService.getConfig().providers!;
    };
    let profiles = await load();
    for (const id of [ProviderName.OpenAI, ProviderName.Minimax, ProviderName.Xai]) {
      expect(profiles[id].authType).toBe(ProviderAuthType.ApiKey);
    }
    expect(profiles.openai.apiKey).toBe(WEB_MODEL_KEY);
    expect(profiles.openai.models?.map(x => x.id)).toEqual([model]);
    await configService.updateConfig({ language: 'en' });
    expect(requests).toEqual([]);
    const extra = { ...provider, displayName: 'Custom', apiKey: 'second-fixture', openaiApiMode: OpenAIApiMode.Responses,
      models: [{ id: model, name: 'Other', contextWindow: 65536, maxTokens: 5000, supportsImage: true,
        supportsThinking: true, supportsVideo: true, customParams: { top_p: 0.75 } }] };
    const save = (entries: typeof profiles) => configService.updateConfig({ providers: normalizeProvidersForSettingsSave(entries) });
    await save({ ...profiles, custom_1: extra, openai: { ...profiles.openai, openaiApiMode: OpenAIApiMode.Responses } });
    expect(buildWebProviders(current, []).providers[0]).toMatchObject({ api: OpenClawApi.OpenAIResponses, apiKey });
    expect(Object.keys(publicModelConfig(current).providers!)).toEqual(['openai', 'custom_1']);
    expect(configService.getConfig().providers?.custom_1.apiKey).toBe(WEB_MODEL_KEY);
    expect(current.providers?.custom_1.apiKey).toBe(extra.apiKey);
    profiles = await load();
    expect(requests.length).toBe(1);
    expect(profiles.custom_1).toMatchObject({ ...extra, apiKey: WEB_MODEL_KEY });
    expect(getWebModel()?.defaultProvider).toBe(ProviderName.OpenAI);
    await save({ ...profiles, openai: { ...profiles.openai, openaiApiMode: OpenAIApiMode.ChatCompletions } });
    expect(buildWebProviders(current, []).providers[0]).toMatchObject({ api: OpenClawApi.OpenAICompletions, apiKey });
    await save({ ...profiles, openai: { ...profiles.openai, enabled: false } });
    expect(current.defaultProvider).toBe('custom_1');
    expect(current.disabledProviders?.openai.apiKey).toBe(apiKey);
    profiles = await load();
    expect(profiles.openai.enabled).toBe(false);
    expect(profiles.custom_1.apiKey).toBe(WEB_MODEL_KEY);
    const { custom_1: _omit, ...rest } = profiles;
    await save(rest);
    expect((await refreshWebModel()).configured).toBe(false);
    expect(current.providers?.custom_1).toBeUndefined();
    expect((await load()).custom_1).toBeUndefined();
    expect(requests.length).toBe(4);
    expect(JSON.stringify(storage.mock.calls)).not.toContain('fixture');
    expect(JSON.stringify(storage.mock.calls)).not.toContain(baseUrl);
  } finally {
    await webStore.remove(CONFIG_KEYS.APP_CONFIG);
    vi.unstubAllGlobals();
  }
});

test('absent and legacy profiles do not acquire provider defaults on boot or model selection', async () => {
  let current = updateConfig({ media: {} });
  const posts: string[] = [];
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { store: webStore } }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === AgentRoute.Sessions) return Response.json(publicModelConfig(current));
    if (url !== AgentRoute.Config) return Response.json({});
    posts.push(String(init.body));
    current = updateConfig(JSON.parse(String(init.body)), current);
    return Response.json({ ok: true, config: publicModelConfig(current) });
  });
  try {
    await loadWebConfig();
    await configService.init();
    const profiles = configService.getConfig().providers!;
    for (const id of [ProviderName.OpenAI, ProviderName.Minimax, ProviderName.Xai]) {
      expect(profiles[id]).toMatchObject({ authType: ProviderAuthType.ApiKey, enabled: false, apiKey: '' });
    }
    expect(posts).toHaveLength(0);
    current = updateConfig({ baseUrl, model, apiKey, models: [model, 'other'] });
    await loadWebConfig();
    await configService.init();
    expect(posts).toHaveLength(0);
    await configService.updateConfig({ model: { ...configService.getConfig().model, defaultModel: 'other' } });
    expect(posts).toHaveLength(1);
    expect(current.model).toBe('other');
    expect(current.apiKey).toBe(apiKey);
    expect(current.providers).toBeUndefined();
    expect(posts[0]).not.toContain(apiKey);
  } finally {
    await webStore.remove(CONFIG_KEYS.APP_CONFIG);
    vi.unstubAllGlobals();
  }
});
