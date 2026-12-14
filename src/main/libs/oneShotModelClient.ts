import { resolveRawApiConfig } from './claudeSettings';
import { OneShotTargetError, type OneShotTargetResolution, toOneShotTarget } from './oneShotTransport';
import { buildProviderSelection } from './providerSelection';

export * from './oneShotTransport';

/** Resolve the current default model into a one-shot target. */
export function resolveOneShotTarget(deps: {
  getProxyToken: () => string | null;
  getProxyBaseUrl?: () => string | null;
}): OneShotTargetResolution {
  const raw = resolveRawApiConfig();
  const config = raw.config;
  const metadata = raw.providerMetadata;
  if (!config?.model.trim()) {
    return { error: OneShotTargetError.NoModel, detail: raw.error };
  }
  const providerName = metadata?.providerName ?? '';
  const proxyBaseUrl = deps.getProxyBaseUrl?.() ?? null;
  const selection = buildProviderSelection({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    modelId: config.model.trim(),
    apiType: config.apiType,
    openaiApiMode: metadata?.openaiApiMode,
    geminiNative: metadata?.geminiNative,
    providerName,
    authType: metadata?.authType,
    codingPlanEnabled: metadata?.codingPlanEnabled,
    supportsImage: metadata?.supportsImage,
    modelName: metadata?.modelName,
    proxyBaseUrl,
  });
  return toOneShotTarget({
    selection,
    providerName,
    apiKey: config.apiKey,
    proxyToken: deps.getProxyToken(),
    proxyBaseUrl,
    authType: metadata?.authType,
  });
}
