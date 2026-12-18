import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from 'vitest';

import { Route } from '../../apps/web/contract';
import { ManagedWeb as M } from '../shared/localWeb/managed';
import { managedPolicy, sharedInstructions } from './managedPolicy';

const owner = 'member';
const content = 'shared instruction';
const pin = { slug: 'example', version: '1.0.0', content, digest: createHash('sha256').update(content).digest('hex') };

test('requires a complete managed provider and rejects modified instructions', async () => {
  await expect(managedPolicy({ RUNTIME_OWNER: owner, WEB_TOKEN: 'internal', MODEL: 'a' })).rejects.toThrow('Incomplete');
  expect(() => sharedInstructions([{ ...pin, content: 'changed' }])).toThrow('Invalid');
});

test('refreshes pins before reservation, isolates credentials and fails closed on budget or owner mismatch', async () => {
  const policy = { owner, paused: false, selected: 'b', skills: [pin] };
  const calls: { messages: { content: string }[] }[] = [];
  const estimates: number[] = [];
  const receipts: unknown[] = [];
  let denied = false;
  const server = createServer(async (req, res) => {
    if (req.url !== Route.completions && (req.headers.authorization !== 'Bearer internal' ||
      req.headers[M.Owner] !== owner)) return res.writeHead(401).end();
    if (req.url === M.Policy) return res.end(JSON.stringify(policy));
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (req.url === Route.reservation) {
      estimates.push(body.input);
      if (denied) return res.writeHead(402).end();
      return res.end(JSON.stringify({ id: 'reserved', capped: true }));
    }
    if (req.url === Route.settlement) {
      receipts.push(body);
      return res.writeHead(204).end();
    }
    if (req.url !== Route.completions || req.headers.authorization !== 'Bearer provider') return res.writeHead(401).end();
    calls.push(body);
    res.end(JSON.stringify({ usage: { prompt_tokens: 17, completion_tokens: 3 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const env: NodeJS.ProcessEnv = { RUNTIME_OWNER: owner, WEB_TOKEN: 'internal', MODEL_CONTROL_URL: url,
    MODEL: 'a', MODEL_ALLOWLIST: 'b', MODEL_API_KEY: 'provider', MODEL_ENDPOINT: url + Route.completions };
  const worker = await managedPolicy(env);
  const send = (model = 'b') => fetch(worker.model.baseUrl + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + worker.model.apiKey },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
  });
  try {
    expect(env.MODEL_API_KEY).toBeUndefined();
    expect(env.WEB_TOKEN).toBeUndefined();
    expect(worker.model.apiKey).not.toBe('provider');
    expect((await send('outside')).status).toBe(403);
    expect((await send()).status).toBe(200);
    expect(worker.model.model).toBe('b');
    expect(calls[0].messages[0].content).toContain(content);
    await expect.poll(() => receipts).toEqual([{ id: 'reserved', input: 17, output: 3, failed: false }]);
    policy.skills = [];
    expect((await send()).status).toBe(200);
    expect(calls[1].messages).toHaveLength(1);
    expect(estimates[0]).toBeGreaterThan(estimates[1]);
    denied = true;
    expect((await send()).status).toBe(402);
    policy.owner = 'other';
    expect((await send()).status).toBe(502);
    expect(worker.paused()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(estimates).toHaveLength(3);
    await expect.poll(() => receipts.length).toBe(2);
  } finally {
    worker.close();
    server.close();
  }
});
