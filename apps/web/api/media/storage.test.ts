import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from 'vitest';

import { bucketSettings } from './storage';

test('path-style storage signs reads, streamed uploads and deletes without exposing keys in URLs', async () => {
  const requests: { method?: string; url?: string; auth?: string; body: string; range?: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization,
      body: Buffer.concat(chunks).toString(), range: req.headers.range });
    if (req.headers.range) res.writeHead(206).end('bc');
    else res.writeHead(200).end();
  }).listen(0,'127.0.0.1');
  try {
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/bucket/prefix';
    const bucket = bucketSettings({
      MEDIA_S3_URL: url, MEDIA_S3_ACCESS_KEY: 'mock-access', MEDIA_S3_SECRET_KEY: 'mock-secret',
    })!;
    async function* chunks() { yield Buffer.from('abc'); yield Buffer.from('def'); }
    await bucket('example', 'PUT', { 'content-type': 'video/mp4', 'content-length': '6',
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }, chunks());
    const result = await bucket('example','GET',{ range: 'bytes=1-2' });
    expect(await result.text()).toBe('bc');
    await bucket('example','DELETE',{});
    expect(requests.map(req => req.method)).toEqual(['PUT','GET','DELETE']);
    expect(requests[0].body).toBe('abcdef');
    expect(requests[1].range).toBe('bytes=1-2');
    for (const req of requests) {
      expect(req.url).toBe('/bucket/prefix/example');
      expect(req.auth).toContain('AWS4-HMAC-SHA256 Credential=mock-access/');
      expect(req.auth).not.toContain('mock-secret');
    }
  } finally { server.close(); }
});
