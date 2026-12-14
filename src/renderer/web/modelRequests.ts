import { ModelDiscoveryErrorCode, ProviderDiscoveryProtocol as Protocol } from '../../shared/providers';
import { AgentRoute } from '../../web/agent/constants';
import { apiJson, postJson } from './api';
import { t } from './files';

type Probe = Window['electron']['api']['fetch'];
type Discover = Window['electron']['providerModels']['discover'];

// Only send the fields needed for the Settings probe. The server reconstructs
// the fixed "Hi" request instead of forwarding caller-controlled headers/body.
const probe: Probe = async ({ provider, url, method, headers, body }) => {
  try {
    if (!provider || method !== 'POST' || !body) throw new Error();
    const path = new URL(url).pathname;
    const gemini = path.match(/\/models\/([^/]+):generateContent$/);
    const apiProtocol = gemini ? Protocol.GoogleGenerativeAI
      : path.endsWith('/v1/messages') ? Protocol.AnthropicMessages
      : path.endsWith('/responses') ? Protocol.OpenAIResponses
      : path.endsWith('/chat/completions') ? Protocol.OpenAICompletions : undefined;
    if (!apiProtocol) throw new Error();
    const model = gemini ? decodeURIComponent(gemini[1]) : JSON.parse(body).model;
    const apiKey = headers['x-goog-api-key'] ?? headers['x-api-key'] ?? headers.Authorization?.replace(/^Bearer /, '');
    return await apiJson<Awaited<ReturnType<Probe>>>(AgentRoute.ModelRequest, postJson({
      provider, apiProtocol, url, apiKey, model,
    }));
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    throw new Error(t(code === ModelDiscoveryErrorCode.InvalidApiKey ? 'fetchModelsInvalidApiKey'
      : code === ModelDiscoveryErrorCode.InvalidBaseUrl ? 'fetchModelsInvalidBaseUrl'
      : code === ModelDiscoveryErrorCode.Aborted ? 'fetchModelsTimeout' : 'connectionFailed'));
  }
};

const discover: Discover = async ({ provider, apiProtocol, apiKey, baseUrl }) => {
  try {
    return await apiJson<Awaited<ReturnType<Discover>>>(AgentRoute.ModelRequest, postJson({
      provider, apiProtocol, apiKey, baseUrl,
    }));
  } catch (error) {
    const code = error instanceof Error && Object.values<string>(ModelDiscoveryErrorCode).includes(error.message)
      ? error.message as ModelDiscoveryErrorCode : ModelDiscoveryErrorCode.NetworkError;
    return { ok: false, code, message: t('fetchModelsNetworkError') };
  }
};

export const modelRequests = { api: { fetch: probe }, providerModels: { discover } };
