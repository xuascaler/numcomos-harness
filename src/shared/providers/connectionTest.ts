import { OpenClawApi, ProviderName } from './constants';
import { isCustomProviderKey, normalizeGeminiApiBaseUrl } from './customProviders';
import { ModelRuntimeProfile, ModelRuntimeProfileSource, resolveModelRuntimeProfile } from './modelRuntimeProfiles';

export const buildOpenAICompatibleChatCompletionsUrl = (baseUrl: string, provider: string): string => {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  if (!normalized) {
    return '/v1/chat/completions';
  }
  if (normalized.endsWith('/chat/completions')) {
    return normalized;
  }

  const isGeminiLike = provider === 'gemini' || normalized.includes('generativelanguage.googleapis.com');
  if (isGeminiLike) {
    if (normalized.endsWith('/v1beta/openai') || normalized.endsWith('/v1/openai')) {
      return `${normalized}/chat/completions`;
    }
    if (normalized.endsWith('/v1beta') || normalized.endsWith('/v1')) {
      const betaBase = normalized.endsWith('/v1')
        ? `${normalized.slice(0, -3)}v1beta`
        : normalized;
      return `${betaBase}/openai/chat/completions`;
    }
    return `${normalized}/v1beta/openai/chat/completions`;
  }

  if (provider === ProviderName.Copilot) {
    return `${normalized}/chat/completions`;
  }

  if (/\/v\d+$/.test(normalized)) {
    return `${normalized}/chat/completions`;
  }
  return `${normalized}/v1/chat/completions`;
};

export const buildOpenAIResponsesUrl = (baseUrl: string): string => {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  if (!normalized) {
    return '/v1/responses';
  }
  if (normalized.endsWith('/responses')) {
    return normalized;
  }
  if (normalized.endsWith('/v1')) {
    return `${normalized}/responses`;
  }
  return `${normalized}/v1/responses`;
};

export const shouldUseMaxCompletionTokensForOpenAI = (provider: string, modelId?: string): boolean => {
  if (provider !== 'openai') {
    return false;
  }
  const normalizedModel = (modelId ?? '').toLowerCase();
  const resolvedModel = normalizedModel.includes('/')
    ? normalizedModel.slice(normalizedModel.lastIndexOf('/') + 1)
    : normalizedModel;
  return resolvedModel.startsWith('gpt-5')
    || resolvedModel.startsWith('o1')
    || resolvedModel.startsWith('o3')
    || resolvedModel.startsWith('o4');
};

export const CONNECTIVITY_TEST_TOKEN_BUDGET = 64;

/** Native Gemini connectivity probe for custom providers in Gemini format. */
export const buildGeminiConnectionTestRequest = (baseUrl: string, modelId: string): {
  url: string;
  body: Record<string, unknown>;
} => ({
  url: `${normalizeGeminiApiBaseUrl(baseUrl)}/models/${encodeURIComponent(modelId)}:generateContent`,
  body: {
    contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    generationConfig: { maxOutputTokens: CONNECTIVITY_TEST_TOKEN_BUDGET },
  },
});

export const buildOpenAIConnectionTestRequestBody = (options: {
  provider: string;
  model: { id: string };
  useResponsesApi: boolean;
}): Record<string, unknown> => {
  if (options.useResponsesApi) {
    return {
      model: options.model.id,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
      max_output_tokens: CONNECTIVITY_TEST_TOKEN_BUDGET,
    };
  }

  const runtimeProfile = resolveModelRuntimeProfile({
    source: isCustomProviderKey(options.provider)
      ? ModelRuntimeProfileSource.Custom
      : ModelRuntimeProfileSource.BuiltIn,
    providerId: options.provider,
    modelId: options.model.id,
    api: OpenClawApi.OpenAICompletions,
  });
  if (runtimeProfile === ModelRuntimeProfile.MoonshotKimiK3) {
    return {
      model: options.model.id,
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: CONNECTIVITY_TEST_TOKEN_BUDGET,
      reasoning_effort: 'max',
    };
  }

  const body: Record<string, unknown> = {
    model: options.model.id,
    messages: [{ role: 'user', content: 'Hi' }],
  };
  if (shouldUseMaxCompletionTokensForOpenAI(options.provider, options.model.id)) {
    body.max_completion_tokens = CONNECTIVITY_TEST_TOKEN_BUDGET;
  } else {
    body.max_tokens = CONNECTIVITY_TEST_TOKEN_BUDGET;
  }
  return body;
};
