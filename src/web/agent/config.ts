import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { type DecisionModelConfig, normalizeDecisionModelConfig } from '../../main/libs/decisionModelConfig';
import { buildDshProvidersPayload, type LobsterProviderConfig } from '../../main/libs/dsh/dshProviderSync';
import { WEB_MODEL_KEY, WebMedia, type WebMediaEndpoint, type WebModelCatalog, WebModelStorage, type WebProvider } from '../../shared/localWeb/models';
import {
  ApiFormat, buildModelCapabilityOverrides, isCustomProviderKey, normalizeGeminiApiBaseUrl,
  OpenAIApiMode, OpenClawApi, ProviderAuthType, ProviderName, ProviderRegistry, resolveCodingPlanBaseUrl, resolveProviderOpenAIApiMode,
} from '../../shared/providers';
import { WEB_MODEL_PROVIDER, webModelId } from '../im/model';
import { AgentError } from './constants';
import { MODEL_SETTINGS, modelVault } from './modelVault';

type Provider = WebProvider & { apiKey: string };
export type MediaEndpoint = WebMediaEndpoint & { apiKey: string };
export interface ModelConfig extends Omit<WebModelCatalog, 'configured' | 'providers'> {
  apiKey: string;
  decision?: DecisionModelConfig;
  providers?: Record<string, Provider>;
  // Only runnable providers and media are exposed to DSH, IM and scheduled jobs.
  disabledProviders?: Record<string, Provider>;
  disabledMedia?: Partial<Record<WebMedia, MediaEndpoint>>;
  media?: Partial<Record<WebMedia, MediaEndpoint>>;
}

const DEFAULT_URL = 'https://api.openai.com/v1';
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const vaults = new WeakMap<ModelConfig, ReturnType<typeof modelVault>>();
const invalid = (): never => { throw new Error(AgentError.InvalidConfig); };
const clean = (max = 256) => z.string().max(max).regex(/^[^\x00-\x1f\x7f]*$/).trim();
const id = clean().min(1);
const limit = z.number().int().positive().max(2147483647).optional();
const providerSchema = z.object({
  enabled: z.boolean().default(true),
  baseUrl: clean(2048),
  clearApiKey: z.boolean().optional(),
  codingPlanEnabled: z.boolean().optional(),
  authType: z.literal(ProviderAuthType.ApiKey).optional(),
  apiKey: clean(8192).default(''),
  displayName: clean().optional(),
  apiFormat: z.enum(ApiFormat).optional(),
  openaiApiMode: z.enum(OpenAIApiMode).optional(),
  models: z.array(z.object({
    id, name: clean().optional(), contextWindow: limit, maxTokens: limit,
    supportsImage: z.boolean().optional(), supportsThinking: z.boolean().optional(),
    supportsVideo: z.boolean().optional(),
    capabilityOverrides: z.object({ image: z.boolean().optional(), thinking: z.boolean().optional() }).optional(),
    customParams: z.record(z.string(), z.json()).optional(),
  })).max(512).default([]),
});
const legacySchema = z.object({
  baseUrl: clean(2048), apiKey: clean(8192).default(''), model: clean(), models: z.array(id).max(512).optional(),
});

function normalizeURL(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password || /[?#]/.test(raw)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) invalid();
  return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

export function isConfigured(config: ModelConfig): boolean {
  return Boolean(config.model && (config.apiKey || LOOPBACK.has(new URL(config.baseUrl).hostname)));
}

function providerURL(baseUrl: string, format: string) {
  const normalized = normalizeURL(baseUrl);
  return format === ApiFormat.Gemini ? normalizeGeminiApiBaseUrl(normalized) : normalized;
}

function actualKey(raw?: string) {
  const value = raw?.trim();
  if (value === WEB_MODEL_KEY || !value) return '';
  // Editing part of a masked value must not turn it into a new credential.
  if (value.includes(WEB_MODEL_KEY[0])) invalid();
  return value;
}

export function resolveWebApiKey(
  config: ModelConfig | undefined, provider: string,
  draft: { baseUrl: string; apiKey?: string; apiFormat?: string; codingPlanEnabled?: boolean },
): string {
  const format = draft.apiFormat ?? ProviderRegistry.get(provider)?.defaultApiFormat ?? ApiFormat.OpenAI;
  const baseUrl = providerURL(draft.baseUrl, format);
  const key = actualKey(draft.apiKey);
  if (key || !config) return key;
  const prior = config.providers?.[provider] ?? config.disabledProviders?.[provider];
  if (prior && prior.baseUrl === baseUrl && (prior.apiFormat ?? ApiFormat.OpenAI) === format
    && !!prior.codingPlanEnabled === !!draft.codingPlanEnabled) return prior.apiKey;
  if (!config.providers && provider === ProviderName.OpenAI && baseUrl === config.baseUrl
    && format === ApiFormat.OpenAI && !draft.codingPlanEnabled) return config.apiKey;
  return '';
}

function legacyConfig(input: Record<string, unknown>, previous?: ModelConfig): ModelConfig {
  const parsed = legacySchema.parse(input);
  const baseUrl = normalizeURL(parsed.baseUrl);
  const prior = previous?.baseUrl === baseUrl ? previous : undefined;
  const models = parsed.models ?? prior?.models;
  return { baseUrl, apiKey: actualKey(parsed.apiKey) || prior?.apiKey || '', model: parsed.model,
    ...(models ? { models: [...new Set(models)] } : {}) };
}

function bindMedia(config: ModelConfig, input: unknown, previous?: ModelConfig) {
  // A settings save does not send media. Rebind to the current provider's
  // credentials, pause with it and remove its media when it is deleted.
  const raw = input ?? (previous?.media || previous?.disabledMedia
    ? { ...previous.disabledMedia, ...previous.media } : undefined);
  if (!raw) return;
  const fields = z.partialRecord(z.enum(WebMedia), z.object({
    model: id, provider: id.optional(), apiKey: clean(8192).optional(), baseUrl: clean(2048).optional(),
  })).parse(raw);
  const result: ModelConfig['media'] = {};
  const paused: ModelConfig['media'] = {};
  for (const kind of Object.values(WebMedia)) {
    const item = fields[kind];
    if (!item) continue;
    if (item.provider) {
      const provider = config.providers?.[item.provider] ?? config.disabledProviders?.[item.provider];
      if (!provider?.baseUrl) {
        if (input === undefined) continue;
        return invalid();
      }
      const target = config.providers?.[item.provider] ? result : paused;
      target[kind] = { provider: item.provider, model: item.model, baseUrl: provider.baseUrl, apiKey: provider.apiKey };
    } else {
      const prior = previous?.media?.[kind];
      const baseUrl = normalizeURL(item.baseUrl || '');
      const apiKey = actualKey(item.apiKey) || (prior && !prior.provider && prior.baseUrl === baseUrl ? prior.apiKey : '');
      if (!apiKey && !LOOPBACK.has(new URL(baseUrl).hostname)) invalid();
      result[kind] = { model: item.model, baseUrl, apiKey };
    }
  }
  config.media = result;
  config.disabledMedia = paused;
}

function parseProviders(input: Record<string, unknown>, previous?: ModelConfig): ModelConfig {
  const { defaultProvider, model, providers: raw } = z.object({
    defaultProvider: clean().default(''), model: clean().default(''), providers: z.record(z.string(), providerSchema),
  }).parse(input);
  if (Object.keys(raw).length > ProviderRegistry.providerIds.length + 30) invalid();
  const providers: Record<string, Provider> = {};
  const disabledProviders: Record<string, Provider> = {};
  for (const [key, { clearApiKey, ...value }] of Object.entries(raw)) {
    if (key === ProviderName.Copilot || key === ProviderName.LobsteraiServer || key === ProviderName.Custom
      || (!ProviderRegistry.get(key) && (!isCustomProviderKey(key) || key.length > 32))) invalid();
    const apiFormat = value.apiFormat ?? ProviderRegistry.get(key)?.defaultApiFormat ?? ApiFormat.OpenAI;
    const baseUrl = value.baseUrl ? providerURL(value.baseUrl, apiFormat) : '';
    if (!baseUrl && (value.enabled || value.apiKey)) invalid();
    const apiKey = !baseUrl || clearApiKey ? '' : resolveWebApiKey(previous, key, { ...value, baseUrl, apiFormat });
    if (value.enabled && !apiKey && !LOOPBACK.has(new URL(baseUrl).hostname)) invalid();
    const seen = new Set<string>();
    const models = value.models.map(item => {
      if (seen.has(item.id)) invalid();
      seen.add(item.id);
      if (item.customParams && /"(?:__proto__|prototype|constructor|authorization|headers|api[_-]?key|password|secret|access[_-]?token)"\s*:/i.test(JSON.stringify(item.customParams))) invalid();
      const supportsImage = item.capabilityOverrides?.image ?? item.supportsImage
        ?? ProviderRegistry.resolveModelSupportsImage(key, item.id);
      const supportsThinking = item.capabilityOverrides?.thinking ?? item.supportsThinking
        ?? ProviderRegistry.resolveModelSupportsThinking(key, item.id);
      const capabilityOverrides = item.capabilityOverrides
        ?? buildModelCapabilityOverrides(key, item.id, { supportsImage, supportsThinking });
      return { ...item, name: item.name || item.id, supportsImage, supportsThinking, capabilityOverrides };
    });
    const target = value.enabled && models.length ? providers : disabledProviders;
    target[key] = { ...value, apiFormat, apiKey, baseUrl, models };
  }
  const selected = providers[defaultProvider];
  if (!Object.hasOwn(providers, defaultProvider)) {
    if (model || defaultProvider || Object.keys(providers).length) invalid();
    return { providers, disabledProviders, model: '', models: [], baseUrl: DEFAULT_URL, apiKey: '' };
  }
  if (!selected.models.some(entry => entry.id === model)) invalid();
  return { providers, disabledProviders, defaultProvider, model, models: selected.models.map(item => item.id),
    baseUrl: selected.baseUrl, apiKey: selected.apiKey };
}

function parseConfig(input: Record<string, unknown>, previous?: ModelConfig, restoring = false): ModelConfig {
  const partial = Object.keys(input).every(key => key === 'media' || key === 'storagePassword');
  const selection = previous?.providers && !input.providers && input.defaultProvider && input.model
    && Object.keys(input).length === 2;
  let config: ModelConfig;
  if (partial && (input.media || input.storagePassword)) {
    config = { ...previous, apiKey: previous?.apiKey ?? '', baseUrl: previous?.baseUrl ?? DEFAULT_URL, model: previous?.model ?? '' };
  } else if (selection && previous) {
    const provider = previous.providers?.[String(input.defaultProvider)];
    if (!provider?.models.some(entry => entry.id === input.model)) return invalid();
    config = { ...previous, defaultProvider: String(input.defaultProvider), model: String(input.model),
      models: provider.models.map(entry => entry.id), baseUrl: provider.baseUrl, apiKey: provider.apiKey };
  } else if (input.providers) {
    config = parseProviders(input, previous);
  } else {
    if (previous?.providers) return invalid();
    config = legacyConfig(input, previous);
    if (!restoring && !isConfigured(config)) invalid();
  }
  bindMedia(config, input.media, previous);
  return config;
}

function forStorage(config: ModelConfig) {
  const { disabledProviders, providers, disabledMedia, media, ...rest } = config;
  return { ...rest, providers: providers && { ...providers, ...disabledProviders },
    media: media && { ...media, ...disabledMedia } };
}

export function updateConfig(input: Record<string, unknown>, previous?: ModelConfig, directory?: string): ModelConfig {
  if (previous?.storage === WebModelStorage.Locked) {
    if (!directory || typeof input.unlockPassword !== 'string') return invalid();
    const store = modelVault(directory, input.unlockPassword);
    const saved = store.files.get<Record<string, unknown>>(MODEL_SETTINGS);
    if (!saved) return invalid();
    const config = parseConfig(saved, undefined, true);
    if (saved.decision) config.decision = normalizeDecisionModelConfig(saved.decision);
    vaults.set(config, store);
    config.storage = WebModelStorage.Unlocked;
    return config;
  }
  const config = parseConfig(input, previous);
  if (previous?.decision) config.decision = previous.decision;
  let store = previous && vaults.get(previous);
  if (input.storagePassword) {
    if (store || !directory || typeof input.storagePassword !== 'string') return invalid();
    store = modelVault(directory, input.storagePassword);
  }
  if (store) {
    store.files.set(MODEL_SETTINGS, forStorage(config));
    vaults.set(config, store);
    config.storage = WebModelStorage.Unlocked;
  }
  return config;
}

export function initialConfig(directory?: string): ModelConfig {
  const blank = { baseUrl: DEFAULT_URL, model: '', apiKey: '' };
  if (directory && existsSync(join(directory, 'model-settings'))) {
    try {
      // A missing file returns null. Encrypted, damaged or unsafe files must
      // never be silently replaced or cause a fallback to another endpoint.
      modelVault(directory).files.get(MODEL_SETTINGS);
    } catch { return { ...blank, storage: WebModelStorage.Locked }; }
  }
  try {
    return legacyConfig({ baseUrl: process.env.OPENAI_BASE_URL || DEFAULT_URL,
      model: process.env.OPENAI_MODEL || '', apiKey: process.env.OPENAI_API_KEY || '' });
  } catch { return blank; }
}

export function saveDecisionConfig(config: ModelConfig, decision: DecisionModelConfig) {
  vaults.get(config)?.files.set(MODEL_SETTINGS, { ...forStorage(config), decision });
  config.decision = decision;
}

export function credentialProtection(config: ModelConfig) {
  return vaults.get(config)?.protection;
}

export function verifyWebStoragePassword(config: ModelConfig, password: string): boolean {
  return config.storage === WebModelStorage.Unlocked && vaults.get(config)?.verifyPassword(password) === true;
}

export function publicModelConfig(config: ModelConfig): WebModelCatalog {
  const { model, models, baseUrl, providers, defaultProvider, storage } = config;
  return { model, models, baseUrl, hasKey: !!config.apiKey, configured: isConfigured(config), defaultProvider, storage,
    media: config.media && Object.fromEntries(Object.entries(config.media).map(([kind, { apiKey, ...entry }]) =>
      [kind, { ...entry, hasKey: !!apiKey }])),
    providers: providers && Object.fromEntries(Object.entries({ ...providers, ...config.disabledProviders }).map(([id, { apiKey, ...provider }]) =>
      [id, { ...provider, hasKey: !!apiKey }])) };
}

export function defaultModelRef(config: ModelConfig) {
  return (config.defaultProvider || WEB_MODEL_PROVIDER) + '/' + config.model;
}

export function resolveWebModel(config: ModelConfig, ref: string) {
  const split = ref.indexOf('/');
  const key = ref.slice(0, split);
  // A scheduled task may still hold a desktop OpenAI prefix when the
  // service is configured solely through OPENAI_* environment variables.
  if (split > 0 && !config.providers && key === ProviderName.OpenAI && ref !== config.model && !config.models?.includes(ref)) {
    return { provider: WEB_MODEL_PROVIDER, model: ref.slice(split + 1) };
  }
  if (split > 0 && config.providers && Object.hasOwn(config.providers, key)) {
    return { provider: key, model: ref.slice(split + 1) };
  }
  return { provider: config.defaultProvider || WEB_MODEL_PROVIDER, model: webModelId(ref) };
}

export function isModelRef(config: ModelConfig, ref: string): boolean {
  const { provider, model } = resolveWebModel(config, ref);
  if (!id.safeParse(model).success || !ref.startsWith(provider + '/')) return false;
  return !config.providers || !!config.providers[provider]?.models.some(entry => entry.id === model);
}

/** Use the same model profile, token limits and endpoint translation as the desktop host. */
export function buildWebProviders(config: ModelConfig, references: Iterable<string>) {
  const providers: Record<string, LobsterProviderConfig> = {};
  if (config.providers) {
    for (const [key, value] of Object.entries(config.providers)) {
      const route = value.codingPlanEnabled && value.apiFormat && value.apiFormat !== ApiFormat.Gemini
        ? resolveCodingPlanBaseUrl(key, true, value.apiFormat, value.baseUrl) : undefined;
      providers[key] = { ...value, enabled: true, baseUrl: route?.baseUrl ?? value.baseUrl,
        apiFormat: resolveProviderOpenAIApiMode(key, value) === OpenAIApiMode.Responses
          ? OpenClawApi.OpenAIResponses : route?.effectiveFormat ?? value.apiFormat };
    }
  } else {
    const ids = new Set([config.model, ...(config.models ?? [])]);
    for (const ref of references) ids.add(resolveWebModel(config, ref).model);
    providers[WEB_MODEL_PROVIDER] = { enabled: true, baseUrl: config.baseUrl, apiKey: config.apiKey,
      apiFormat: ApiFormat.OpenAI, models: [...ids].map(id => ({ id, name: id, contextWindow: 128000, maxTokens: 8192 })) };
  }
  for (const value of Object.values(providers)) {
    // The desktop translator recognizes IPv4 loopback and localhost only.
    if (!value.apiKey && new URL(value.baseUrl!).hostname === '[::1]') value.apiKey = 'local';
  }
  return buildDshProvidersPayload({ providers });
}
