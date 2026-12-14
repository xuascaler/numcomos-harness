import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { WebModelStorage } from '../../shared/localWeb/models';
import { ApiFormat, OpenAIApiMode, OpenClawApi } from '../../shared/providers';
import { buildWebProviders, defaultModelRef, initialConfig, isModelRef, publicModelConfig, resolveWebModel, updateConfig } from './config';

const model = 'vendor/same';
const apiKey = 'fixture-remote-secret';
const providers = {
  custom_0: { baseUrl: 'https://example.test/v1', apiKey, openaiApiMode: OpenAIApiMode.Responses,
    models: [{ id: model, supportsImage: true, supportsThinking: true, contextWindow: 12000, maxTokens: 20000 }] },
  custom_1: { baseUrl: 'http://127.0.0.1:8080/v1', apiFormat: ApiFormat.Anthropic, models: [{ id: model }] },
  custom_2: { baseUrl: 'http://localhost:8080/openai', apiFormat: ApiFormat.Gemini, models: [{ id: 'gemini' }] },
};
const settings = { model, defaultProvider: 'custom_0', providers };

test('uses the original DSH translator and keeps provider prefixes on namespaced models', () => {
  const config = updateConfig(settings);
  expect(resolveWebModel(config, defaultModelRef(config))).toEqual({ provider: 'custom_0', model });
  expect(resolveWebModel(config, 'custom_1/' + model)).toEqual({ provider: 'custom_1', model });
  expect(isModelRef(config, 'custom_1/' + model)).toBe(true);
  expect(isModelRef(config, 'unknown/' + model)).toBe(false);
  expect(isModelRef(config, 'custom_1/other')).toBe(false);
  const payload = buildWebProviders(config, []);
  expect(payload.providers).toMatchObject([
    { id: 'custom_0', api: OpenClawApi.OpenAIResponses, apiKey, models: [
      { id: model, input: ['text', 'image'], contextWindow: 12000, maxTokens: 12000 },
    ] },
    { id: 'custom_1', api: OpenClawApi.AnthropicMessages, baseURL: 'http://127.0.0.1:8080' },
    { id: 'custom_2', api: OpenClawApi.GoogleGenerativeAI, baseURL: 'http://localhost:8080/v1beta' },
  ]);
});

test('never returns or transfers a key between providers, protocols or paths', () => {
  const config = updateConfig(settings);
  const view = publicModelConfig(config);
  expect(JSON.stringify(view)).not.toContain(apiKey);
  expect(view.providers?.custom_0.hasKey).toBe(true);
  expect(updateConfig({ ...view }, config).apiKey).toBe(apiKey);
  for (const changes of [{ baseUrl: providers.custom_0.baseUrl + '/other' }, { apiFormat: ApiFormat.Anthropic }]) {
    expect(() => updateConfig({ ...view, providers: { custom_0: { ...view.providers?.custom_0, ...changes } } }, config)).toThrow();
  }
  expect(() => updateConfig({ ...view, defaultProvider: 'custom_3', providers: { custom_3: view.providers?.custom_0 } }, config)).toThrow();
});

test('encrypted profile survives restart and authenticates all contents before reuse', ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'lobster-models-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const password = 'only-a-test-password';
  const memory = updateConfig(settings, undefined, directory);
  expect(readdirSync(directory)).toEqual([]);
  const unlocked = updateConfig({ ...settings, storagePassword: password }, memory, directory);
  const path = join(directory, 'model-settings');
  const filename = join(path, readdirSync(path)[0]);
  const data = readFileSync(filename);
  for (const secret of [model, apiKey, password]) expect(data.includes(secret)).toBe(false);
  expect(unlocked.storage).toBe(WebModelStorage.Unlocked);
  updateConfig({ defaultProvider: 'custom_1', model }, unlocked, directory);
  const locked = initialConfig(directory);
  expect(locked.storage).toBe(WebModelStorage.Locked);
  expect(() => updateConfig(settings, locked, directory)).toThrow();
  expect(() => updateConfig({ unlockPassword: 'wrong-password' }, locked, directory)).toThrow();
  const restored = updateConfig({ unlockPassword: password }, locked, directory);
  expect(restored.providers?.custom_0.apiKey).toBe(apiKey);
  expect(defaultModelRef(restored)).toBe('custom_1/' + model);
  data[data.length - 1] ^= 1;
  writeFileSync(filename, data);
  expect(() => updateConfig({ unlockPassword: password }, initialConfig(directory), directory)).toThrow();
});
