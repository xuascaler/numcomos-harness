import { afterEach, expect, test, vi } from 'vitest';

import { WEB_MODEL_KEY } from '../../shared/localWeb/models';
import { ApiFormat } from '../../shared/providers';
import { AgentRoute } from '../../web/agent/constants';
import { buildProvidersExport, importProviders, parseProvidersImport } from '../services/providerTransfer';
import { encryptProviderTransfer } from '../services/providerTransferCrypto';
import { ProviderTransferErrorCode as Code } from '../services/providerTransferTypes';
import { prepareWebProviderExport, webEncryptProviders } from './providerTransfer';

vi.mock('../services/i18n', () => ({ i18nService: { t: (key: string) => key } }));

const password = 'web-qa-only-export';
const unlockPassword = 'web-qa-only-storage';
const apiKey = 'test-credential';
const provider = {
  apiKey: WEB_MODEL_KEY, baseUrl: 'http://localhost:8000/v1', enabled: true, apiFormat: ApiFormat.OpenAI,
  models: [{ id: 'example', name: 'Example' }],
};
const current = { custom_0: provider, custom_1: provider };
afterEach(() => { vi.unstubAllGlobals(); });

test('web export keeps a keyless loopback service distinct from a service with a stored key', async () => {
  const draft = prepareWebProviderExport(current, {
    baseUrl: provider.baseUrl, model: 'example', configured: true,
    providers: { custom_0: { ...provider, hasKey: false }, custom_1: { ...provider, hasKey: true } },
  });
  expect(draft.custom_0.apiKey).toBe('');
  expect(draft.custom_1.apiKey).toBe(WEB_MODEL_KEY);
  const fetch = vi.fn(async (route: string, init: RequestInit) => {
    expect(route).toBe(AgentRoute.ExportProviders);
    const data = JSON.parse(String(init.body));
    expect(data).toMatchObject({ includeApiKeys: true, password, unlockPassword });
    expect(data.providers.custom_0.apiKey).toBe('');
    expect(data.providers.custom_1.apiKey).toBe(WEB_MODEL_KEY);
    data.providers.custom_1.apiKey = apiKey;
    return Response.json(await encryptProviderTransfer(JSON.stringify(data.providers), password));
  });
  vi.stubGlobal('fetch', fetch);
  const encrypt = webEncryptProviders(unlockPassword);
  const plain = await buildProvidersExport(draft, { includeApiKeys: false, encrypt });
  expect(fetch).not.toHaveBeenCalled();
  expect(plain).not.toContain(WEB_MODEL_KEY);
  const restored = await importProviders(parseProvidersImport(plain), current, '', true);
  expect(restored.custom_1.apiKey).toBe(WEB_MODEL_KEY);
  const encrypted = await buildProvidersExport(draft, { includeApiKeys: true, encrypt, password });
  expect(fetch).toHaveBeenCalledOnce();
  expect(encrypted).not.toContain(apiKey);
  const next = await importProviders(parseProvidersImport(encrypted), {}, password, true);
  expect(next.custom_0.apiKey).toBe('');
  expect(next.custom_1.apiKey).toBe(apiKey);
});

test('importing a masked placeholder cannot create a credential reference or transfer an existing key', async () => {
  const forged = await buildProvidersExport(current, { includeApiKeys: true, password });
  await expect(importProviders(parseProvidersImport(forged), current, password, true))
    .rejects.toMatchObject({ code: Code.InvalidFile });
  const changed = await buildProvidersExport({ custom_1: { ...provider, baseUrl: provider.baseUrl + '/different' } });
  await expect(importProviders(parseProvidersImport(changed), current, '', true))
    .rejects.toMatchObject({ code: Code.EndpointConflict });
  expect(current.custom_1.apiKey).toBe(WEB_MODEL_KEY);
});

test('no fallback to client-side encryption when server reauthentication fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: Code.UnlockFailed }, { status: 403 })));
  await expect(buildProvidersExport(current, { includeApiKeys: true, encrypt: webEncryptProviders('wrong'), password }))
    .rejects.toMatchObject({ code: Code.UnlockFailed });
});
