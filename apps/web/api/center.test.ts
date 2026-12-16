import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Management as Op, Ops, Route } from '../contract';
import { platform } from './platform';
import { hash } from './tenants';

const database = process.env.TEST_DATABASE_URL;
test.skipIf(!database)('accounts, signed OIDC login, session revocation and pinned releases', async () => {
  const sql = postgres(database!);
  const stamp = Date.now();
  const admin = 'admin' + stamp, owner = 'spare' + stamp;
  const secret = 'k'.repeat(36) + stamp;
  const users = [admin, owner].map(id => ({ id, loginHash: hash(secret + id), workerToken: secret + id + 'w' }));
  const origin = 'https://console.example', issuer = 'https://login.example';
  const manager = await platform({ webhook: 'https://alert.example', users, admins: [admin], reserved: [owner], database: database!, idleMs: 60000,
    oidc: { origin, issuer, client: 'console', secret } });
  manager.server.listen(0, '127.0.0.1');
  await once(manager.server, 'listening');
  const base = 'http://127.0.0.1:' + (manager.server.address() as AddressInfo).port;
  const send = (path: string, token: string, body?: object) => fetch(base + path, {
    headers: { authorization: 'Bearer ' + token }, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  });
  const change = (data: object) => send(Route.users, secret + admin, data);
  const profile = { owner, label: 'Staff', subject: owner, admin: false, enabled: true, action: Op.save };
  const skill = { slug: 'test-' + stamp, version: '1.0.0', content: 'Summarize', action: Op.publish };
  try {
    expect((await send(Route.identity, secret + owner)).status).toBe(401);
    expect((await change(profile)).status).toBe(200);
    const { token } = await (await change({ owner, action: Op.rotate })).json();
    expect((await send(Route.users, token)).status).toBe(403);
    expect((await send(Route.ops, token)).status).toBe(403);
    const pause = { owner, action: Ops.pause };
    expect((await send(Route.ops, token, pause)).status).toBe(403);
    expect((await send(Route.ops, secret + admin, pause)).status).toBe(200);
    expect((await send(Route.ops, secret + admin, { owner, action: Ops.restart })).status).toBe(409);
    expect((await send(Route.ops, secret + admin, { owner, action: Ops.model, model: 'unknown' })).status).toBe(400);
    const dashboard = await (await send(Route.ops, secret + admin)).json();
    expect(dashboard.runtimes).toContainEqual(expect.objectContaining({ owner, paused: true }));
    expect(dashboard.audit).toContainEqual(expect.objectContaining({ actor: admin, action: Ops.pause, target: owner }));
    expect(JSON.stringify(dashboard)).not.toContain(secret);
    expect(JSON.stringify(dashboard)).not.toContain(token);
    expect((await send(Route.skills, token, skill)).status).toBe(403);
    expect((await send(Route.skills, secret + admin, skill)).status).toBe(200);
    expect((await send(Route.skills, secret + admin, skill)).status).toBe(409);
    expect((await send(Route.skills, token, { ...skill, action: Op.install })).status).toBe(200);
    expect((await (await send(Route.skills, token)).json())[0].installed).toBe(true);
    expect((await (await send(Route.skills, secret + admin)).json())[0].installed).toBe(false);

    const deliver = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', deliver);
    const now = Date.now() + 180000;
    await manager.notify([owner], now);
    await manager.notify([owner], now + 1000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith('https://alert.example', expect.objectContaining({
      body: expect.stringContaining('heartbeat'),
    }));
    await sql`UPDATE lobster_runtimes SET sleeping=true WHERE owner=${owner}`;
    await manager.notify([owner], now + 3000);
    expect(deliver).toHaveBeenLastCalledWith('https://alert.example', expect.objectContaining({
      body: expect.stringContaining('resolved'),
    }));
    vi.unstubAllGlobals();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const original = fetch;
    let nonce = '';
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (!String(url).startsWith(issuer)) return original(url, init);
      if (String(url).endsWith('/keys')) return Response.json({ keys: [publicKey.export({ format: 'jwk' })] });
      if (String(url).endsWith('/token')) {
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const iat = Math.floor(Date.now() / 1000);
        const jwt = encode({ alg: 'RS256' }) + '.' + encode({ iss: issuer, sub: owner, aud: 'console', nonce, iat, exp: iat + 60 });
        return Response.json({ access_token: 'access', token_type: 'Bearer',
          id_token: jwt + '.' + sign('sha256', Buffer.from(jwt), privateKey).toString('base64url') });
      }
      return Response.json({ issuer, authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys' });
    });
    const login = await fetch(base + Route.login, { redirect: 'manual' });
    expect(login.status).toBe(303);
    const params = new URL(login.headers.get('location')!).searchParams;
    nonce = params.get('nonce')!;
    expect(params.get('code_challenge_method')).toBe('S256');
    const callback = base + Route.callback + '?code=test&state=' + params.get('state');
    const complete = () => fetch(callback, { redirect: 'manual',
      headers: { cookie: login.headers.get('set-cookie')!.split(';')[0] } });
    expect((await fetch(callback)).status).toBe(403);
    const result = await complete();
    expect(result.status).toBe(303);
    expect((await complete()).status).toBe(403);
    const cookie = result.headers.get('set-cookie')!.split(';')[0];
    const identity = () => fetch(base + Route.identity, { headers: { cookie } });
    expect((await (await identity()).json()).owner).toBe(owner);
    expect((await fetch(base + Route.skills, { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect((await change({ ...profile, enabled: false })).status).toBe(200);
    expect((await identity()).status).toBe(401);
    expect((await send(Route.identity, token)).status).toBe(401);
    expect((await change(profile)).status).toBe(200);
    expect((await send(Route.identity, token)).status).toBe(401);
  } finally {
    vi.unstubAllGlobals();
    manager.server.close();
    await manager.close();
    await sql`DELETE FROM lobster_runtimes WHERE owner IN (${admin},${owner})`;
    await sql`DELETE FROM lobster_audit WHERE actor IN (${admin},${owner})`;
    await sql`DELETE FROM lobster_skills WHERE slug=${skill.slug}`;
    await sql.end();
  }
}, 20000);
