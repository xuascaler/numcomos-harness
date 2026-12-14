import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { decryptProviderTransfer, validateEncryptedProvidersFile } from '../../renderer/services/providerTransferCrypto';
import { ProviderTransferErrorCode as Code } from '../../renderer/services/providerTransferTypes';
import { WEB_MODEL_KEY } from '../../shared/localWeb/models';
import { ApiFormat } from '../../shared/providers';
import { initialConfig, updateConfig } from './config';
import { AgentRoute } from './constants';
import { exportWebProviders } from './providerTransfer';

const password = 'secret export password';
const unlockPassword = 'a different storage password';
const secret = 'test-only-credential';
const provider = {
  baseUrl: 'https://model.example.test/v1', apiFormat: ApiFormat.OpenAI, enabled: true,
  models: [{ id: 'sample', name: 'Sample' }], apiKey: WEB_MODEL_KEY,
};
const providers = { custom_0: provider };
const config = { model: 'sample', defaultProvider: 'custom_0', providers: { custom_0: { ...provider, apiKey: secret } } };
const request = (overrides: Record<string, unknown> = {}) => new Request('http://localhost' + AgentRoute.ExportProviders, {
  method: 'POST', body: JSON.stringify({ providers, includeApiKeys: true, password, unlockPassword, ...overrides }),
});

test('web export needs both explicit consent and the current storage password, and returns only authenticated v3 ciphertext', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'web-provider-export-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const memory = updateConfig(config);
  expect((await exportWebProviders(request(), memory)).status).toBe(403);
  const saved = updateConfig({ storagePassword: unlockPassword }, memory, directory);
  expect((await exportWebProviders(request(), initialConfig(directory))).status).toBe(403);
  expect((await exportWebProviders(request({ unlockPassword: password }), saved)).status).toBe(403);
  expect((await exportWebProviders(request({ includeApiKeys: false }), saved)).status).toBe(400);
  expect(await (await exportWebProviders(request({ password: 'short' }), saved)).json()).toEqual({ error: Code.WeakPassword });
  const response = await exportWebProviders(request(), saved);
  expect(response.status).toBe(200);
  const json = await response.text();
  for (const value of [secret, WEB_MODEL_KEY, unlockPassword, password]) expect(json).not.toContain(value);
  const file = validateEncryptedProvidersFile(JSON.parse(json));
  expect(JSON.parse(await decryptProviderTransfer(file, password))).toEqual(config.providers);
  await expect(decryptProviderTransfer(file, unlockPassword)).rejects.toMatchObject({ code: Code.DecryptFailed });
  expect(saved.providers?.custom_0.apiKey).toBe(secret);
});

test('masked keys cannot move to a different provider, endpoint, protocol or coding plan', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'web-provider-export-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const saved = updateConfig({ ...config, storagePassword: unlockPassword }, undefined, directory);
  for (const changed of [
    { custom_1: provider },
    { custom_0: { ...provider, baseUrl: provider.baseUrl + '/elsewhere' } },
    { custom_0: { ...provider, apiFormat: ApiFormat.Anthropic } },
    { custom_0: { ...provider, codingPlanEnabled: true } },
  ]) {
    const response = await exportWebProviders(request({ providers: changed }), saved);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: Code.EndpointConflict });
  }
});
