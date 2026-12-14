import { testDecisionModelConnection } from '../../main/libs/decisionModelClient';
import {
  applyDecisionModelConfigUpdate, type DecisionModelConfig, DEFAULT_DECISION_MODEL_CONFIG,
  normalizeDecisionModelConfig, toDecisionModelConfigView,
} from '../../main/libs/decisionModelConfig';
import { discoverDecisionModels } from '../../main/libs/decisionModelDiscovery';
import { createDshDecisionToolProvider } from '../../main/libs/dsh/dshDecisionTool';
import { DecisionModelIpcChannel as Action, DecisionModelProvider } from '../../shared/decisionModel/constants';
import { canSaveDecisionModelEndpoint } from '../../shared/decisionModel/endpoint';
import { WebModelStorage } from '../../shared/localWeb/models';
import { type ModelConfig, saveDecisionConfig } from './config';
import { AgentError } from './constants';

const MASK = '••••••••';
const read = (config: ModelConfig) => config.decision ?? DEFAULT_DECISION_MODEL_CONFIG;

function allowed(raw: string) {
  const url = new URL(raw);
  return !url.username && !url.password && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

function safeFetch(url: string, init?: RequestInit) {
  if (!allowed(url)) throw new Error(AgentError.InvalidConfig);
  return fetch(url, { ...init, redirect: 'error', credentials: 'omit' });
}

export function decisionProvider(config: () => ModelConfig) {
  return createDshDecisionToolProvider({ getConfig: () => read(config()), fetch: safeFetch });
}

function view(config: DecisionModelConfig) {
  const result = toDecisionModelConfigView(config);
  result.apiKey = result.apiKey ? MASK : '';
  result.apiKeys = Object.fromEntries(Object.keys(result.apiKeys).map(key => [key, MASK]));
  return Response.json(result, { headers: { 'cache-control': 'no-store' } });
}

function candidate(current: DecisionModelConfig, draft: unknown) {
  const next = applyDecisionModelConfigUpdate(current, draft);
  const sameEndpoint = current.endpoint === next.endpoint;
  for (const provider of Object.values(DecisionModelProvider)) {
    const changed = provider === DecisionModelProvider.Compatible && !sameEndpoint;
    if (next.apiKeys[provider] === MASK) next.apiKeys[provider] = changed ? '' : current.apiKeys[provider];
    else if (changed && next.apiKeys[provider] === current.apiKeys[provider]) delete next.apiKeys[provider];
  }
  if (!canSaveDecisionModelEndpoint(next, current.endpoint)
    || (next.endpoint && (!allowed(next.endpoint) || /[?#]/.test(next.endpoint)))) throw new Error(AgentError.InvalidConfig);
  return normalizeDecisionModelConfig(next);
}

export async function decisionAction(request: Request, settings: { config: ModelConfig }) {
  const failed = () => Response.json({ error: AgentError.InvalidConfig }, { status: 400 });
  try {
    const { action, draft } = await request.json() as { action: Action; draft?: unknown };
    const config = settings.config;
    if (config.storage === WebModelStorage.Locked) return failed();
    const current = read(config);
    if (action === Action.GetConfig) return view(current);
    const next = candidate(current, draft);
    if (action === Action.SaveConfig) {
      if (next.enabled && !next.model) return failed();
      saveDecisionConfig(config, next);
      return view(next);
    }
    if (action === Action.TestConnection) {
      return Response.json(await testDecisionModelConnection(next, { fetch: safeFetch, signal: request.signal }));
    }
    if (action === Action.DiscoverModels) {
      return Response.json(await discoverDecisionModels(next, { fetch: safeFetch, signal: request.signal }));
    }
    return failed();
  } catch { return failed(); }
}
