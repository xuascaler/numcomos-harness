import { afterEach, expect, test, vi } from 'vitest';

import { modelRequests } from '../src/renderer/web/modelRequests';
import { WEB_MODEL_KEY } from '../src/shared/localWeb/models';
import { ApiFormat, ModelDiscoveryErrorCode as Code, ProviderDiscoveryProtocol as Protocol, ProviderName } from '../src/shared/providers';
import type { ModelConfig } from '../src/web/agent/config';
import { AgentRoute } from '../src/web/agent/constants';
import { modelRequest } from '../src/web/agent/modelRequests';

const secret = 'sk-fixture-8888';
const relay = 'https://example.invalid/base/v1';
const provider = 'custom_0';
const model = 'example/test';
const config: ModelConfig = {
  apiKey: secret, baseUrl: relay, model,
  providers: { [provider]: { baseUrl: relay, apiKey: secret, apiFormat: ApiFormat.OpenAI, models: [] } },
};
const list = { provider, apiProtocol: Protocol.OpenAICompletions, apiKey: WEB_MODEL_KEY, baseUrl: relay };
const probe = { provider, apiProtocol: Protocol.OpenAICompletions, apiKey: WEB_MODEL_KEY, model, url: relay + '/chat/completions' };

function post(input: unknown, settings = config, signal?: AbortSignal) {
  return modelRequest(new Request('http://localhost' + AgentRoute.ModelRequest,
    { method: 'POST', body: JSON.stringify(input), signal }), settings);
}

function bridge(upstream: (url: string, init: RequestInit) => Promise<Response>) {
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url === AgentRoute.ModelRequest
    ? post(JSON.parse(String(init.body))) : upstream(url, init));
}

afterEach(() => { vi.unstubAllGlobals(); });

test('browser test discards caller-provided messages and headers, and preserves the upstream status', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json(
    { error: { message: 'model output limit was reached ' + secret }, other: secret },
    { status: 429, headers: { 'x-reflected': secret } },
  ));
  bridge(upstream);
  const result = await modelRequests.api.fetch({
    provider, method: 'POST', url: probe.url, headers: { Authorization: 'Bearer ' + WEB_MODEL_KEY, Cookie: 'do not send' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'sensitive' }] }),
  });
  expect(result).toMatchObject({ ok: false, status: 429, data: { error: { message: expect.stringContaining('model output limit') } } });
  expect(JSON.stringify(result)).not.toContain(secret);
  const [url, init] = upstream.mock.calls[0];
  expect(url).toBe(probe.url);
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
  expect(init.headers).toEqual({ Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' });
  expect(JSON.parse(String(init.body))).toEqual({ model, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] });
});

test('list models delegates to desktop parser, redacts echoed keys and handles HTTP failures', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [{ id: model, display_name: secret, context_length: 128000 }] }));
  bridge(upstream);
  const result = await modelRequests.providerModels.discover(list);
  expect(result).toMatchObject({ ok: true, models: [{ id: model, contextWindow: 128000 }] });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(upstream).toHaveBeenCalledWith(relay + '/models', expect.objectContaining({
    method: 'GET', redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer ' + secret }),
  }));
  upstream.mockResolvedValueOnce(Response.json({ error: { message: secret } }, { status: 401 }));
  const failure = await modelRequests.providerModels.discover(list);
  expect(failure).toMatchObject({ ok: false, status: 401, code: Code.AuthError });
  expect(JSON.stringify(failure)).not.toContain(secret);
});

test('different host, path, protocol or provider cannot use another saved key', async () => {
  const upstream = vi.fn();
  bridge(upstream);
  for (const input of [
    { ...probe, url: 'https://other.invalid/v1/chat/completions' },
    { ...probe, url: 'https://example.invalid/other/v1/chat/completions' },
    { ...probe, provider: 'custom_1' }, { ...list, baseUrl: 'https://other.invalid' },
    { ...list, apiProtocol: Protocol.AnthropicMessages },
    { ...probe, url: relay + '/messages', apiProtocol: Protocol.AnthropicMessages },
  ]) {
    expect(await (await post(input)).json()).toEqual({ code: Code.InvalidApiKey });
  }
  expect(upstream).not.toHaveBeenCalled();
});

test('not a proxy for arbitrary methods, paths, plaintext remote hosts, credentials, headers or request bodies', async () => {
  const upstream = vi.fn();
  bridge(upstream);
  for (const input of [
    { ...probe, url: relay + '/admin' }, { ...probe, method: 'DELETE' }, { ...probe, body: '{}' },
    { ...list, headers: { Cookie: 'cookie' } }, { ...list, baseUrl: 'https://user:password@example.invalid' },
    { ...list, baseUrl: 'http://remote.invalid/v1' }, { ...list, baseUrl: relay + '?bad=x' },
    { ...probe, url: 'http://localhost.example.invalid/v1/responses', apiProtocol: Protocol.OpenAIResponses },
    { ...probe, apiKey: 'bad\r\nheader' },
  ]) expect((await post({ ...input, apiKey: input.apiKey === WEB_MODEL_KEY ? secret : input.apiKey })).ok).toBe(false);
  expect(upstream).not.toHaveBeenCalled();
});

test('local HTTP supports OpenAI Responses, Anthropic and Gemini using desktop probe payloads', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ value: secret }));
  bridge(upstream);
  for (const [suffix, headers, expected] of [
    ['/v1/responses', { Authorization: 'Bearer ' + secret }, { max_output_tokens: 64, model }],
    ['/v1/messages', { 'x-api-key': secret }, { max_tokens: 64, model }],
    ['/v1beta/models/example%2Ftest:generateContent', { 'x-goog-api-key': secret }, { generationConfig: { maxOutputTokens: 64 } }],
  ] as const) {
    const url = 'http://127.0.0.1:12345' + suffix;
    const result = await modelRequests.api.fetch({ provider, url, method: 'POST', headers, body: JSON.stringify({ model }) });
    expect(result).toMatchObject({ ok: true, status: 200, data: {} });
    const last = upstream.mock.calls.at(-1)!;
    expect(last[0]).toBe(url);
    expect(last[1].headers).toMatchObject(headers);
    expect(JSON.parse(String(last[1].body))).toMatchObject(expected);
  }
});

test('disabled provider with Coding Plan resolves only its effective endpoint', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [] }));
  bridge(upstream);
  const saved = { ...config, disabledProviders: { [ProviderName.Qwen]: {
    baseUrl: relay, apiKey: secret, apiFormat: ApiFormat.Anthropic, codingPlanEnabled: true, models: [],
  } } };
  const draft = { ...list, provider: ProviderName.Qwen };
  expect((await post(draft, saved)).ok).toBe(false);
  const target = 'https://coding.dashscope.aliyuncs.com/v1';
  expect((await post({ ...draft, baseUrl: target }, saved)).ok).toBe(true);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream.mock.calls[0][0]).toBe(target + '/models');
});

test('transport failures and caller cancellation expose no upstream diagnostics', async () => {
  bridge(async () => { throw new Error('network ' + secret); });
  expect(await (await post(probe)).json()).toEqual({ code: Code.NetworkError });
  expect(await (await post(probe, config, AbortSignal.abort())).json()).toEqual({ code: Code.Aborted });
});

test('saved keyless local providers can probe and discover only their own endpoint', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [{ id: model }] }));
  bridge(upstream);
  const baseUrl = 'http://127.0.0.1:5210/v1';
  const local: ModelConfig = { ...config, apiKey: '', baseUrl,
    providers: { [provider]: { baseUrl, apiKey: '', apiFormat: ApiFormat.OpenAI, models: [{ id: model, name: model }] } } };
  expect((await post({ ...probe, url: baseUrl + '/chat/completions' }, local)).ok).toBe(true);
  expect((await post({ ...list, baseUrl }, local)).ok).toBe(true);
  expect((await post({ ...list, baseUrl: 'http://127.0.0.1:5211/v1' }, local)).ok).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(2);
  for (const [, init] of upstream.mock.calls) expect(new Headers(init.headers).has('authorization')).toBe(false);
});
