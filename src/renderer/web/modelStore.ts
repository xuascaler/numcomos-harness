import { WEB_MODEL_KEY, type WebModelCatalog, WebModelStorage, type WebProvider } from '../../shared/localWeb/models';
import {
  ApiFormat, canonicalizeDshProviderId, isCustomProviderKey, OpenAIApiMode, ProviderAuthType,
  type ProviderConfig, ProviderName, ProviderRegistry, resolveProviderOpenAIApiMode,
} from '../../shared/providers';
import { AgentRoute } from '../../web/agent/constants';
import { WEB_MODEL_PROVIDER } from '../../web/im/model';
import { type AppConfig, CONFIG_KEYS, defaultConfig, REMOVED_PROVIDER_MODELS_MIGRATION_VERSION } from '../config';
import { hydrateStoredConfig, markCurrentProviderModelMigrationsApplied } from '../services/config';
import { apiJson, postJson } from './api';
import { loadBrowserPreferences, saveBrowserPreferences } from './browse';
import { enterprise } from './enterpriseHost';
import { managedOwner } from './managed';
import type { Catalog } from './protocol';

const storageKey = (key: string) => (enterprise || managedOwner
  ? 'lobster-server:' + (enterprise?.scope ?? managedOwner) + ':' : 'lobster-local:') + key;
const secret = /api[_-]?key|token|password|secret|^key$/i;
const inMemory = new Map<string, unknown>();
export const WEB_MODEL_UPDATED = 'lobster-web-model-updated';
export function modelIds(model: string, alternatives: string[] = []) {
  return [...new Set([model, ...alternatives].map(value => value.trim()).filter(Boolean))];
}

export function publicSettings(value: unknown) {
  return JSON.stringify(value, (key, item) => secret.test(key) && typeof item === 'string' ? '' : item);
}

function read(key: string) {
  if (inMemory.has(key)) return inMemory.get(key);
  const value = localStorage.getItem(storageKey(key));
  return value ? JSON.parse(value) : null;
}

type ActiveModel = Omit<Catalog, 'sessions'>;
let webModel: ActiveModel | undefined;
export function getWebModel() { return webModel; }

function publish(model: ActiveModel) {
  webModel = { ...model, models: modelIds(model.model, model.models) };
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WEB_MODEL_UPDATED));
  return webModel;
}

export async function refreshWebModel(): Promise<ActiveModel> {
  return publish(await apiJson<ActiveModel>(AgentRoute.Config));
}

/** The desktop renderer includes a provider prefix even for the original
 * single-endpoint configuration. Preserve additional slashes in model IDs. */
export function webSessionRef(ref: string): string {
  if (!ref || ref.startsWith(WEB_MODEL_PROVIDER + '/')) return ref;
  const split = ref.indexOf('/');
  if (webModel?.providers) {
    const key = canonicalizeDshProviderId(ref.slice(0, split));
    if (split > 0 && Object.prototype.hasOwnProperty.call(webModel.providers, key)) return key + ref.slice(split);
    return webModel.defaultProvider ? webModel.defaultProvider + '/' + ref : ref;
  }
  const model = ref.startsWith(ProviderName.OpenAI + '/') ? ref.slice(split + 1) : ref;
  return model ? WEB_MODEL_PROVIDER + '/' + model : '';
}

function credential(id: string, source: WebProvider) {
  // Local, keyless custom models are also service-managed. The desktop
  // Settings form otherwise disables them on an unrelated provider save.
  const requiresKey = id !== ProviderName.Ollama && id !== ProviderName.LmStudio;
  return source.hasKey || (requiresKey && source.hasKey === false && source.enabled !== false) ? WEB_MODEL_KEY : '';
}

export async function loadWebConfig() {
  const key = CONFIG_KEYS.APP_CONFIG;
  const config: AppConfig = structuredClone(read(key) || defaultConfig);
  const { sessions: _sessions, ...catalog } = await apiJson<Catalog>(enterprise ? AgentRoute.Config : AgentRoute.Sessions);
  const { configured, model, models, baseUrl, providers, defaultProvider, hasKey } = publish(catalog);
  config.usageAnalyticsEnabled = false;
  config.browserWebAccess = await loadBrowserPreferences();
  // These are current profiles, not historic desktop app data. Don't re-add
  // removed preset models or rewrite the profile during configService.init.
  config.providerModelMigrationVersions = markCurrentProviderModelMigrationsApplied(config.providerModelMigrationVersions);
  config.removedProviderModelsMigrationVersion = REMOVED_PROVIDER_MODELS_MIGRATION_VERSION;
  const selected = defaultProvider || ProviderName.OpenAI;
  const sources: Record<string, WebProvider> = providers ?? (configured ? {
    [selected]: { baseUrl, hasKey, apiFormat: ApiFormat.OpenAI, openaiApiMode: OpenAIApiMode.ChatCompletions,
      models: modelIds(model, models).map(id => ({ id, name: id })) },
  } : {});
  config.providers = {};
  for (const [id, source] of Object.entries(sources)) {
    const { hasKey: _key, ...fields } = structuredClone(source);
    config.providers[id] = { ...fields, enabled: source.enabled !== false, apiKey: credential(id, source) };
  }
  // Desktop MiniMax treats an absent authType as OAuth. No account-backed
  // sign-in is attempted for these built-in providers in the web edition.
  for (const id of [ProviderName.Minimax, ProviderName.OpenAI, ProviderName.Xai]) {
    const provider = config.providers[id] ?? defaultConfig.providers?.[id];
    if (provider) config.providers[id] = { ...structuredClone(provider), authType: ProviderAuthType.ApiKey };
  }
  config.api = { key: config.providers[selected]?.apiKey ?? '', baseUrl };
  config.model = { defaultModel: configured ? model : '', defaultModelProvider: configured ? selected : undefined,
    availableModels: Object.values(sources).filter(p => p.enabled !== false).flatMap(p => p.models) };
  inMemory.set(key, config);
}

// Use only fields present in the desktop provider editor. Never transmit
// desktop OAuth tokens or defaults injected by the renderer at startup.
function providerFields(id: string, p: ProviderConfig) {
  const apiFormat = p.apiFormat ?? ProviderRegistry.get(id)?.defaultApiFormat ?? ApiFormat.OpenAI;
  return {
    enabled: p.enabled, baseUrl: p.baseUrl, displayName: p.displayName?.trim() || undefined,
    apiKey: p.apiKey, apiFormat, codingPlanEnabled: !!p.codingPlanEnabled,
    openaiApiMode: p.openaiApiMode ?? resolveProviderOpenAIApiMode(id, { ...p, apiFormat }),
    authType: p.authType === ProviderAuthType.ApiKey ? p.authType : undefined,
    models: p.models ?? [],
  };
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function saveProviders(next: AppConfig, previous: AppConfig) {
  if (!webModel || !next.providers || webModel.storage === WebModelStorage.Locked) return;
  const catalog = webModel;
  const prior = previous.providers ?? {};
  const hydrated = hydrateStoredConfig(previous).providers ?? {};
  const registered = catalog.providers ?? (catalog.configured ? { [ProviderName.OpenAI]: prior[ProviderName.OpenAI] } : {});
  const providers: Record<string, ReturnType<typeof providerFields> & { clearApiKey?: boolean }> = {};
  let edited = Object.keys(registered).some(id => !next.providers?.[id]);
  for (const [id, provider] of Object.entries(next.providers)) {
    if (id === ProviderName.Copilot || id === ProviderName.LobsteraiServer || id === ProviderName.Custom) continue;
    const fields = providerFields(id, provider);
    const unchanged = [prior[id], hydrated[id]].some(old => old && equal(fields, providerFields(id, old)));
    if (!isCustomProviderKey(id) && !(id in registered) && !provider.enabled && !provider.apiKey && unchanged) continue;
    if (!unchanged) edited = true;
    providers[id] = fields;
    if (!provider.apiKey && prior[id]?.apiKey === WEB_MODEL_KEY) providers[id].clearApiKey = true;
  }

  const available = Object.entries(providers).filter(([, p]) => p.enabled && p.models.length);
  const wanted = next.model.defaultModelProvider && canonicalizeDshProviderId(next.model.defaultModelProvider);
  const selected = available.find(([id]) => id === wanted)
    ?? available.find(([, p]) => p.models.some(m => m.id === next.model.defaultModel)) ?? available[0];
  const defaultProvider = selected?.[0] ?? '';
  const provider = selected?.[1];
  const model = provider?.models.find(m => m.id === next.model.defaultModel)?.id ?? provider?.models[0]?.id ?? '';
  const changed = previous.model.defaultModel !== model || (previous.model.defaultModelProvider ?? '') !== defaultProvider;
  if (!edited && !changed) return;
  const models = modelIds(model, provider?.models.map(item => item.id));
  const legacy = !catalog.providers && catalog.configured && defaultProvider === ProviderName.OpenAI
    && Object.keys(providers).length === 1 && provider.apiFormat === ApiFormat.OpenAI
    && provider.openaiApiMode === OpenAIApiMode.ChatCompletions && !provider.displayName && !provider.clearApiKey
    && (!edited || provider.models.every(m => m.id === m.name && Object.keys(m).length === 2));
  const payload = legacy
    ? { baseUrl: provider.baseUrl, apiKey: provider.apiKey, model, models }
    : edited ? { defaultProvider, model, providers } : { defaultProvider, model };
  const result = await apiJson<{ config?: WebModelCatalog }>(AgentRoute.Config, postJson(payload));
  const current = publish(result.config ? { ...result.config, engine: catalog.engine }
    : { ...catalog, configured: !!model, defaultProvider, model, models, baseUrl: provider?.baseUrl || catalog.baseUrl });
  next.model = { defaultModel: model, defaultModelProvider: defaultProvider || undefined,
    availableModels: available.flatMap(([, item]) => item.models) };
  // configService retains this object. Replace submitted keys before its
  // update event fires, and before any later read-modify-write.
  for (const [id, item] of Object.entries(next.providers)) {
    const stored = current.providers?.[id];
    item.apiKey = stored ? credential(id, stored) : item.apiKey ? WEB_MODEL_KEY : '';
  }
  next.api = { baseUrl: current.baseUrl, key: next.providers[defaultProvider]?.apiKey || '' };
}

export const webStore = {
  get: async (key: string) => structuredClone(read(key)),
  set: async (key: string, value: unknown) => {
    if (!enterprise && key === CONFIG_KEYS.APP_CONFIG) {
      const next = value as AppConfig;
      const previous = read(key) as AppConfig | null;
      if (previous && !managedOwner) await saveProviders(next, previous);
      await saveBrowserPreferences(next.browserWebAccess, previous?.browserWebAccess);
    }
    const local = key === CONFIG_KEYS.APP_CONFIG
      ? { ...(value as AppConfig), providers: undefined, model: undefined, api: undefined } : value;
    localStorage.setItem(storageKey(key), publicSettings(local));
    inMemory.set(key, structuredClone(value));
  },
  remove: async (key: string) => {
    inMemory.delete(key);
    localStorage.removeItem(storageKey(key));
  },
};
