import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

import { ManagedWeb } from '../../../src/shared/localWeb/managed';
import { Route } from '../contract';

type Target = { endpoint: string; key: string; provider: string };
type Usage = { input: number; output: number };
type Options = { control: string; owner: string; token: string; primary: Target;
  instructions?: (model: string) => Promise<string | undefined>;
  prices: Record<string, Usage>; streamUsage?: boolean; fallback?: Target & { models: string[] }; output: number };

async function readModelRequest(req: IncomingMessage) {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > 16 * 1024 * 1024) throw new RangeError();
    parts.push(part);
  }
  const body = JSON.parse(Buffer.concat(parts).toString());
  if (typeof body?.model !== 'string' || !Array.isArray(body.messages)) throw new SyntaxError();
  return { body, length };
}

// Observe only the provider's usage envelope, never store or log response text.
export function usageReader(streaming: boolean) {
  let tail = '';
  let usage: Usage | undefined;
  const decoder = new TextDecoder();
  function parse(line: string) {
    try {
      const data = JSON.parse(line)?.usage;
      const input = data?.prompt_tokens, output = data?.completion_tokens;
      if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) usage = { input, output };
    } catch { /* SSE comments, [DONE], or a provider without usage. */ }
  }
  return {
    push(chunk: Uint8Array) {
      tail += decoder.decode(chunk, { stream: true });
      if (streaming) {
        const lines = tail.split('\n');
        tail = lines.pop()!;
        for (const line of lines) if (line.startsWith('data:')) parse(line.slice(5));
      }
      if (tail.length > 8 * 1024 * 1024) tail = '';
    },
    finish() {
      tail += decoder.decode();
      parse(streaming ? tail.replace(/^data:/, '') : tail);
      return usage;
    },
  };
}

// Only the co-located DSH and Web worker receive this ephemeral loopback credential.
export async function modelGateway(options: Options) {
  const { owner, token, control, primary, fallback, prices } = options;
  const key = randomUUID();
  if (!Number.isInteger(options.output) || options.output < 1 || options.output > 1000000
    || !owner || !token || !primary.key || !/^https?:$/.test(new URL(control).protocol)
    || (fallback && (!fallback.key || !fallback.models.length || new URL(fallback.endpoint).protocol !== 'https:'))) {
    throw new Error('Invalid model gateway configuration');
  }
  const retryPrimary = new Map<string, number>();
  const send = (route: string, data: object) => fetch(new URL(route, control), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + token, 'x-runtime-owner': owner, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  async function receipt(data: object) {
    for (let n = 0; n < 3; n++) {
      try {
        const result = await send(Route.settlement, data);
        await result.body?.cancel();
        if (result.ok) return;
      } catch { /* Recording the same receipt twice is safe. */ }
      await wait(200 * (n + 1));
    }
    console.error('[ModelGateway] Receipt unavailable, keeping reservation');
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    const finish = (status: number) => { res.writeHead(status); res.end(); };
    if (req.method !== 'POST' || req.url !== Route.completions || req.headers.authorization !== 'Bearer ' + key) return finish(403);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
    const parsed = await readModelRequest(req);
    const body = parsed.body;
    let length = parsed.length;
    if (options.instructions) {
      const instructions = await options.instructions(body.model);
      if (instructions === undefined) return finish(403);
      if (instructions) {
        body.messages.unshift({ role: 'system', content: instructions });
        length = Math.max(length, Buffer.byteLength(JSON.stringify(body)));
      }
    }
    if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined) return finish(400);
    const output = body.max_completion_tokens ?? body.max_tokens ?? options.output;
    const n = body.n ?? 1;
    if (body.max_tokens === null || body.max_completion_tokens === null || body.n === null ||
      !Number.isSafeInteger(output * n) || output * n > 1e9 || !Number.isInteger(n) || n < 1 || n > 128 || !Number.isSafeInteger(output) || output <= 0) return finish(400);
    const model: string = body.model;
    const price = Object.hasOwn(prices, model) ? prices[model] : null;
    const backup = fallback?.models.includes(model) ? fallback : undefined;
    const targets = backup ? Date.now() < (retryPrimary.get(model) ?? 0) ? [backup] : [primary, backup] : [primary];
    for (const target of targets) {
      let id: string | undefined, capped = false;
      const deadline = Date.now() + 30000;
      while (!id) {
        signal.throwIfAborted();
        const response = await send(Route.reservation, { provider: target.provider, model, input: length,
          output: output * n, price });
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 429 && Date.now() < deadline) {
            await wait(250 + Math.random() * 250, undefined, { signal });
            continue;
          }
          if (response.status === 402 && options.instructions) {
            res.writeHead(402, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: ManagedWeb.Budget, code: ManagedWeb.Budget } }));
            return;
          }
          return finish(response.status);
        }
        ({ id, capped } = await response.json());
        if (!id) throw new Error('Missing reservation');
      }
      let failed = true;
      let usage: Usage | undefined = { input: 0, output: 0 };
      try {
        signal.throwIfAborted();
        const payload = { ...body };
        if (capped && body.max_completion_tokens === undefined && body.max_tokens === undefined) payload.max_tokens = output;
        if (body.stream && options.streamUsage !== false) {
          payload.stream_options = { ...body.stream_options, include_usage: true };
        }
        usage = undefined;
        const response = await fetch(target.endpoint, { method: 'POST', signal, redirect: 'error',
          headers: { authorization: 'Bearer ' + target.key, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          usage = { input: 0, output: 0 };
          // Never repeat an ambiguous request, or switch providers after streaming starts.
          if (target === primary && backup && [429, 503].includes(response.status)) {
            retryPrimary.set(model, Date.now() + 30000);
            continue;
          }
          return finish(response.status);
        }
        const reader = usageReader(!!body.stream);
        res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
        for await (const chunk of response.body) {
          reader.push(chunk);
          if (!res.write(chunk)) await once(res, 'drain', { signal });
        }
        usage = reader.finish();
        failed = false;
        res.end();
        return;
      } finally {
        await receipt({ id, ...usage, failed });
      }
    }
  }
  const server = createServer((req, res) => {
    void route(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else { res.writeHead(502); res.end(); }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { key, endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + Route.completions,
    close: () => server.close() };
}
