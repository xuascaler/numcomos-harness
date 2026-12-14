import { STATUS_CODES } from 'node:http';

import { z } from 'zod';

import {
  buildModelDiscoveryUrls, DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS, discoverProviderModels,
  normalizeDiscoveryApiKey, readErrorDetail,
} from '../../main/libs/providerModelDiscovery';
import { WEB_MODEL_KEY } from '../../shared/localWeb/models';
import {
  ApiFormat, isCustomProviderKey, ModelDiscoveryErrorCode as Code, ProviderDiscoveryProtocol as Protocol,
  ProviderName, ProviderRegistry, resolveCodingPlanBaseUrl,
} from '../../shared/providers';
import {
  buildGeminiConnectionTestRequest, buildOpenAICompatibleChatCompletionsUrl,
  buildOpenAIConnectionTestRequestBody, buildOpenAIResponsesUrl, CONNECTIVITY_TEST_TOKEN_BUDGET,
} from '../../shared/providers/connectionTest';
import { type ModelConfig, resolveWebApiKey } from './config';

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const noStore = { 'cache-control': 'no-store' };
const endpoint = z.string().trim().max(4096).regex(/^https?:\/\//i).regex(/^[^\x00-\x1f\x7f\\?#]+$/);
const common = {
  provider: z.string().max(64).refine(id => isCustomProviderKey(id) || !!ProviderRegistry.get(id)),
  apiProtocol: z.enum(Protocol),
  apiKey: z.string().trim().max(8192).optional(),
};
const inputSchema = z.union([
  z.strictObject({ ...common, baseUrl: endpoint }),
  z.strictObject({ ...common, url: endpoint, model: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/) }),
]);
type Input = z.infer<typeof inputSchema>;
type Probe = Extract<Input, { url: string }>;

function checked(raw: string, origin?: string) {
  if (!URL.canParse(raw)) throw new Error(Code.InvalidBaseUrl);
  const url = new URL(raw);
  if (url.username || url.password || (origin && origin !== url.origin)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHosts.has(url.hostname)))) {
    throw new Error(Code.InvalidBaseUrl);
  }
  return url;
}

function probeUrl(baseUrl: string, input: Probe) {
  switch (input.apiProtocol) {
    case Protocol.GoogleGenerativeAI: return buildGeminiConnectionTestRequest(baseUrl, input.model).url;
    case Protocol.AnthropicMessages: return baseUrl + (baseUrl.endsWith('/v1') ? '/messages' : '/v1/messages');
    case Protocol.OpenAIResponses: return buildOpenAIResponsesUrl(baseUrl);
    case Protocol.OpenAICompletions: return buildOpenAICompatibleChatCompletionsUrl(baseUrl, input.provider);
  }
}

// A mask is a reference to one provider's credential. Rebuild the saved
// destination, including any built-in transport switch, before resolving it.
function savedKey(config: ModelConfig, input: Input) {
  const { provider, apiProtocol } = input;
  const prior = config.providers?.[provider] ?? config.disabledProviders?.[provider]
    ?? (!config.providers && provider === ProviderName.OpenAI
      ? { baseUrl: config.baseUrl, apiFormat: ApiFormat.OpenAI, codingPlanEnabled: false } : undefined);
  if (!prior) return undefined;
  let format = prior.apiFormat ?? ProviderRegistry.get(provider)?.defaultApiFormat ?? ApiFormat.OpenAI;
  let baseUrl = prior.baseUrl.replace(/\/+$/, '');
  if (format !== ApiFormat.Gemini) {
    const switchable = [ApiFormat.OpenAI, ApiFormat.Anthropic] as const;
    if (switchable.some(item => ProviderRegistry.getSwitchableBaseUrl(provider, item)?.replace(/\/+$/, '') === baseUrl)) {
      baseUrl = ProviderRegistry.getSwitchableBaseUrl(provider, format) ?? baseUrl;
    }
    const plan = resolveCodingPlanBaseUrl(provider, !!prior.codingPlanEnabled, format, baseUrl);
    baseUrl = plan.baseUrl.replace(/\/+$/, '');
    format = plan.effectiveFormat;
  }
  const requested = apiProtocol === Protocol.AnthropicMessages ? ApiFormat.Anthropic
    : apiProtocol === Protocol.GoogleGenerativeAI ? ApiFormat.Gemini : ApiFormat.OpenAI;
  if (format !== requested) return undefined;
  const original = checked(baseUrl);
  if ('url' in input) {
    if (checked(probeUrl(baseUrl, input), original.origin).href !== checked(input.url).href) return undefined;
  } else {
    if (original.origin !== checked(input.baseUrl).origin) return undefined;
    const candidates = (base: string) => buildModelDiscoveryUrls(base, apiProtocol, provider);
    if (JSON.stringify(candidates(input.baseUrl)) !== JSON.stringify(candidates(baseUrl))) return undefined;
  }
  return resolveWebApiKey(config, provider, { ...prior, apiKey: WEB_MODEL_KEY });
}

function probeRequest(input: Probe, apiKey?: string): RequestInit {
  const { apiProtocol, provider, model } = input;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;
  if (apiProtocol === Protocol.GoogleGenerativeAI) {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    body = buildGeminiConnectionTestRequest('', model).body;
  } else if (apiProtocol === Protocol.AnthropicMessages) {
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = { model, max_tokens: CONNECTIVITY_TEST_TOKEN_BUDGET, messages: [{ role: 'user', content: 'Hi' }] };
  } else {
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    body = buildOpenAIConnectionTestRequestBody({ provider, model: { id: model }, useResponsesApi: apiProtocol === Protocol.OpenAIResponses });
  }
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

function reply(value: unknown, apiKey?: string) {
  // Providers can echo credentials in a failed request or in a model name.
  const secrets = apiKey ? [...new Set([apiKey, encodeURIComponent(apiKey)])] : [];
  const json = JSON.stringify(value, (_key, field: unknown) => typeof field !== 'string' ? field
    : secrets.reduce((text, key) => text.split(key).join(WEB_MODEL_KEY), field));
  return new Response(json, { headers: { ...noStore, 'content-type': 'application/json' } });
}

export async function modelRequest(request: Request, config: ModelConfig) {
  const fail = (code: Code, status = 400) => Response.json({ code }, { status, headers: noStore });
  const parsed = inputSchema.safeParse(await request.json().catch((): null => null));
  if (!parsed.success) return fail(Code.InvalidBaseUrl);
  const input = parsed.data;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS)]);
  try {
    signal.throwIfAborted();
    const url = checked('url' in input ? input.url : input.baseUrl);
    if ('url' in input) {
      const path = url.pathname;
      const allowed = {
        [Protocol.OpenAICompletions]: '/chat/completions',
        [Protocol.OpenAIResponses]: '/responses',
        [Protocol.AnthropicMessages]: '/v1/messages',
        [Protocol.GoogleGenerativeAI]: `/models/${encodeURIComponent(input.model)}:generateContent`,
      };
      if (!path.endsWith(allowed[input.apiProtocol])) return fail(Code.InvalidBaseUrl);
    }
    let key: string | undefined;
    try {
      const masked = input.apiKey === WEB_MODEL_KEY;
      const rawKey = masked ? savedKey(config, input) : input.apiKey;
      // A saved keyless loopback endpoint still has a reference in the desktop editor.
      // An unmatched reference must never fall through to an unauthenticated request.
      if (masked && (rawKey === undefined || (!rawKey && !localHosts.has(url.hostname)))) return fail(Code.InvalidApiKey);
      key = normalizeDiscoveryApiKey(rawKey);
    } catch { return fail(Code.InvalidApiKey); }
    const send = (target: string, init?: RequestInit) => fetch(checked(target, url.origin).href,
      { ...init, signal: init?.signal ?? signal, redirect: 'error', credentials: 'omit' });
    if ('baseUrl' in input) {
      const result = await discoverProviderModels({ ...input, apiKey: key }, { fetch: send, signal: request.signal });
      return reply(result, key);
    }
    const response = await send(url.href, probeRequest(input, key));
    const message = response.ok ? undefined : await readErrorDetail(response);
    if (response.ok) await response.body?.cancel().catch((): void => {});
    return reply({
      ok: response.ok, status: response.status, statusText: STATUS_CODES[response.status] ?? '',
      headers: {}, data: message ? { error: { message } } : {},
    }, key);
  } catch (error) {
    if (signal.aborted) return fail(Code.Aborted, 504);
    if (error instanceof Error && error.message === Code.InvalidBaseUrl) return fail(Code.InvalidBaseUrl);
    return fail(Code.NetworkError, 502);
  }
}
