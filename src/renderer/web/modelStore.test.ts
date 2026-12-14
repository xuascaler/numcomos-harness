import { expect, test, vi } from 'vitest';

import { AgentRoute } from '../../web/agent/constants';
import { CONFIG_KEYS } from '../config';
import { getWebModel, loadWebConfig, publicSettings, webSessionRef, webStore } from './modelStore';

test('models selected for the local endpoint round-trip without exposing unrelated provider models in IM', async () => {
  const baseUrl = 'http://localhost:8080/v1';
  const model = 'test-main';
  const alternative = 'vendor/other';
  const key = CONFIG_KEYS.APP_CONFIG;
  const saved: unknown[] = [];
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === AgentRoute.Sessions) {
      return Response.json({ configured: true, baseUrl, model, models: [model, alternative, model] });
    }
    expect(url).toBe(AgentRoute.Config);
    saved.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  try {
    await loadWebConfig();
    expect(getWebModel()?.models).toEqual([model, alternative]);
    const config = await webStore.get(key);
    const provider = config.providers[config.model.defaultModelProvider];
    expect(provider.models).toEqual([{ id: model, name: model }, { id: alternative, name: alternative }]);
    await webStore.set(key, config);
    expect(saved).toEqual([]);
    provider.models.pop();
    await webStore.set(key, config);
    expect(saved).toEqual([{ baseUrl, apiKey: '', model, models: [model] }]);
  } finally {
    await webStore.remove(key);
    vi.unstubAllGlobals();
  }
});

test('stored browser preferences drop nested provider credentials', () => {
  const raw = publicSettings({
    api: { key: 'secret', baseUrl: 'https://localhost/v1' },
    providers: { custom: { apiKey: 'secret', accessToken: 'secret', apiFormat: 'openai' } },
  });
  expect(raw).not.toContain('secret');
  expect(JSON.parse(raw).providers.custom.apiFormat).toBe('openai');
});

test('changing the agent updates new API calls while pending writes retain the original owner', async () => {
  const { apiFetch, bindAgent } = await import('./api');
  let active = 'first';
  const headers: Headers[] = [];
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    headers.push(new Headers(options.headers));
    return new Response();
  });
  try {
    bindAgent(() => active);
    await apiFetch('/');
    active = 'second';
    await apiFetch('/');
    await apiFetch('/', {}, 'first');
    expect(headers.map(h => h.get('X-Lobster-Agent'))).toEqual(['first', 'second', 'first']);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('switching among provider-qualified models updates only the selection, never the credential list', async () => {
  const model = 'vendor/model';
  const baseUrl = 'https://example.test';
  const key = CONFIG_KEYS.APP_CONFIG;
  const saved: unknown[] = [];
  const storage = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: storage, removeItem: vi.fn() });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === AgentRoute.Sessions) return Response.json({ configured: true, baseUrl, model,
      defaultProvider: 'custom_0', providers: {
        custom_0: { baseUrl, models: [{ id: model, name: model }] },
        custom_1: { baseUrl, models: [{ id: model, name: model, supportsImage: true }] },
      },
    });
    if (url === AgentRoute.Config) saved.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  try {
    await loadWebConfig();
    expect(webSessionRef('custom_1/' + model)).toBe('custom_1/' + model);
    expect(webSessionRef(model)).toBe('custom_0/' + model);
    const config = await webStore.get(key);
    expect(config.providers.custom_1.models[0].supportsImage).toBe(true);
    config.model.defaultModelProvider = 'custom_1';
    await webStore.set(key, config);
    expect(saved).toEqual([{ model, defaultProvider: 'custom_1' }]);
    expect(storage.mock.calls[0][1]).not.toContain(baseUrl);
    expect(webSessionRef(model)).toBe('custom_1/' + model);
  } finally {
    await webStore.remove(key);
    vi.unstubAllGlobals();
  }
});
