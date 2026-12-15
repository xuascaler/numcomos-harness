import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Catalog, type Fleet, Ops, Route } from '../contract';
import { platform } from './platform';
import { authenticate, hash, owners } from './tenants';

const token = 'a'.repeat(40);
const owner = { id: 'owner1', loginHash: hash(token), workerToken: 'w'.repeat(40) };
const users = owners(JSON.stringify([owner]));

test('only tenant credentials authenticate and names and secrets cannot collide', () => {
  expect(authenticate(users, 'Bearer ' + token)).toEqual(owner);
  expect(authenticate(users, 'Bearer ' + owner.workerToken)).toBeUndefined();
  expect(authenticate(users, 'Bearer ' + token + 'x')).toBeUndefined();
  for (const id of ['../other', 'bad.name', 'User', '']) {
    expect(() => owners(JSON.stringify([{ ...owner, id }]))).toThrow();
  }
  expect(() => owners(JSON.stringify([owner, { ...owner, id: 'owner2' }]))).toThrow();
  expect(() => owners(JSON.stringify([{ ...owner, workerToken: token }]))).toThrow();
});

const connection = process.env.TEST_DATABASE_URL;
test.skipIf(!connection)('Postgres serializes idle, dispatch, generation changes and scheduled wake', async () => {
  const sql = postgres(connection!);
  const tenant = { ...owner, id: 'test' + Date.now() };
  let generation = 'boot1', busy = true, calls = 0;
  const due = Date.now() + 600000;
  const worker = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer ' + owner.workerToken);
    expect(req.headers['x-runtime-owner']).toBe(tenant.id);
    if (req.method === 'POST') calls++;
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({ owner: tenant.id, generation, busy, due, body }));
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  const address = () => 'http://127.0.0.1:' + (worker.address() as AddressInfo).port;
  const scale = vi.fn(async (_id: string, replicas: 0 | 1) => {
    if (replicas === 1) generation = generation === 'boot1' ? 'boot2' : 'boot3';
  });
  const patch = vi.fn(async () => {});
  const endpoint = 'https://model.example/v1/chat/completions';
  const manager = await platform({ settings: { endpoints: [endpoint, 'https://other.example/v1/chat/completions'], patch, vault: Buffer.alloc(32, 1) }, users: [tenant], admins: [tenant.id], database: connection!, idleMs: 60000, scale, address });
  try {
    await Promise.all([manager.tick(tenant), manager.tick(tenant)]);
    expect(calls).toBe(1);
    await sql`UPDATE lobster_runtimes SET last_active=0,checked=0 WHERE owner=${tenant.id}`;
    await manager.tick(tenant);
    expect(scale).not.toHaveBeenCalled();
    busy = false;
    await sql`UPDATE lobster_runtimes SET last_active=0,checked=0 WHERE owner=${tenant.id}`;
    await manager.tick(tenant);
    expect(scale).toHaveBeenCalledWith(tenant.id, 0);
    await sql`UPDATE lobster_runtimes SET checked=0 WHERE owner=${tenant.id}`;
    await manager.tick(tenant);
    expect(calls).toBe(3);
    await sql`UPDATE lobster_runtimes SET next_due=1 WHERE owner=${tenant.id}`;
    await manager.tick(tenant);
    expect(scale).toHaveBeenCalledWith(tenant.id, 1);
    expect(calls).toBe(4);
    const [row] = await sql`SELECT * FROM lobster_runtimes WHERE owner=${tenant.id}`;
    expect(row.generation).toBe('boot2');
    expect(row.sleeping).toBe(false);
    manager.server.listen(0, '127.0.0.1');
    await once(manager.server, 'listening');
    const base = 'http://127.0.0.1:' + (manager.server.address() as AddressInfo).port;
    const headers = { authorization: 'Bearer ' + token };
    expect((await fetch(base + Route.control, { headers })).status).toBe(404);
    expect((await fetch(base + Route.agent)).status).toBe(401);
    expect((await (await fetch(base + Route.agent, { headers })).json()).owner).toBe(tenant.id);
    const body = JSON.stringify({ id: 'task' });
    const result = await fetch(base + Route.tasks, { headers, body, method: 'DELETE' });
    expect((await result.json()).body).toBe(body);
    const action = (op: string, extra?: object) => fetch(base + Route.ops, {
      headers, method: 'POST', body: JSON.stringify({ owner: tenant.id, action: op, ...extra }),
    });
    const limits = { cpu: 1200, memory: 2000 };
    expect((await action(Ops.quota, limits)).status).toBe(409);
    busy = true;
    expect((await action(Ops.sleep)).status).toBe(409);
    expect((await action(Ops.restart)).status).toBe(409);
    busy = false;
    expect((await action(Ops.sleep)).status).toBe(200);
    expect((await action(Ops.quota, { ...limits, cpu: 0 })).status).toBe(400);
    expect((await action(Ops.provider, { endpoint: 'https://invalid.example', key: 'not-recorded' })).status).toBe(400);
    expect(patch).not.toHaveBeenCalled();
    expect((await action(Ops.quota, limits)).status).toBe(200);
    expect((await action(Ops.provider, { endpoint, key: 'not-recorded' })).status).toBe(200);
    expect(patch).toHaveBeenCalledTimes(2);
    const dashboard = await (await fetch(base + Route.ops, { headers })).text();
    expect(dashboard).not.toContain('not-recorded');
    expect(dashboard).toContain(endpoint);
    expect((await action(Ops.resetProvider)).status).toBe(200);
    const profile = { name: tenant.id, endpoint, key: 'not-recorded', models: ['main', 'alternate'] };
    expect((await action(Catalog.save, profile)).status).toBe(200);
    const fleet = async (): Promise<Fleet> => (await fetch(base + Route.ops, { headers })).json();
    const saved = (await fleet()).providers.find(p => p.name === tenant.id)!;
    expect(saved.models).toEqual(profile.models);
    expect(JSON.stringify(await fleet())).not.toContain(profile.key);
    const [stored] = await sql`SELECT * FROM lobster_providers WHERE id=${saved.id}`;
    expect(JSON.stringify(stored)).not.toContain(profile.key);
    expect((await action(Catalog.save, { ...saved, key: '', endpoint: 'https://other.example/v1/chat/completions' })).status).toBe(400);
    expect((await action(Ops.assign, saved)).status).toBe(200);
    expect(patch).toHaveBeenLastCalledWith(tenant.id, { action: Ops.provider, providerId: saved.id, endpoint, key: profile.key, models: profile.models }, expect.any(String));
    expect((await action(Catalog.remove, saved)).status).toBe(409);
    expect((await action(Catalog.save, { ...saved, key: '', models: ['updated'] })).status).toBe(200);
    expect((await action(Ops.assign, saved)).status).toBe(409);
    const updated = (await fleet()).providers.find(p => p.id === saved.id)!;
    expect(updated.revision).toBe(2);
    expect((await fleet()).runtimes.find(r => r.owner === tenant.id)?.provider_revision).toBe(1);
    expect((await action(Ops.assign, updated)).status).toBe(200);
    expect((await action(Ops.resetProvider)).status).toBe(200);
    expect((await action(Catalog.remove, updated)).status).toBe(200);
    const count = calls;
    expect((await fetch(base + Route.ops, { headers })).status).toBe(200);
    expect(calls).toBe(count);
    expect((await action(Ops.wake)).status).toBe(200);
    expect(generation).toBe('boot3');
  } finally {
    worker.close();
    manager.server.close();
    await manager.close();
    await sql`DELETE FROM lobster_audit WHERE actor=${tenant.id}`;
    await sql`DELETE FROM lobster_runtimes WHERE owner=${tenant.id}`;
    await sql`DELETE FROM lobster_providers WHERE name=${tenant.id}`;
    await sql.end();
  }
}, 20000);
