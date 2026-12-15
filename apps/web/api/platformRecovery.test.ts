import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Catalog, ChangeState, type Fleet, Observe, Ops, Route } from '../contract';
import * as center from './center';
import { PatchRejected, type Settings } from './kubernetes';
import { platform } from './platform';
import { hash } from './tenants';

const database = process.env.TEST_DATABASE_URL;
const integration = test.skipIf(!database);
const endpoint = 'https://model.example/v1/chat/completions';
const address = (server: Server) => 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

async function fixture() {
  const sql = postgres(database!, { onnotice: () => {} });
  const prefix = 'p' + randomUUID().slice(0, 8);
  const tokens = Array.from({ length: 14 }, () => randomUUID());
  const users = tokens.map((token, i) => ({ id: prefix + i, loginHash: hash(token), workerToken: randomUUID() }));
  const actor = users[13].id;
  let busy = false;
  const worker = createServer((req, res) => {
    const owner = req.headers['x-runtime-owner'];
    res.end(JSON.stringify({ owner, generation: 'new', busy, due: null }));
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  const scale = vi.fn(async (_owner: string, _replicas: 0 | 1) => {});
  const patch = vi.fn<Settings['patch']>(async () => {});
  const instances: Awaited<ReturnType<typeof platform>>[] = [];
  async function start() {
    const manager = await platform({ database: database!, users, admins: [actor], idleMs: 60000, maxConcurrentStarts: 3,
      settings: { endpoints: [endpoint], vault: Buffer.alloc(32, 2), patch }, address: () => address(worker), scale });
    instances.push(manager);
    manager.server.listen(0, '127.0.0.1');
    await once(manager.server, 'listening');
    async function call(index: number, path: string, body?: object, observe = false) {
      const response = await fetch(address(manager.server) + path, {
        headers: { authorization: 'Bearer ' + tokens[index], ...(observe && { [Observe.request]: Observe.enabled }) }, method: body ? 'POST' : 'GET',
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000),
      });
      return { status: response.status, sample: response.headers.get(Observe.sample), value: await response.json() };
    }
    return { manager, call, admin: (action: string, extra?: object) => call(13, Route.ops,
      { owner: users[0].id, action, ...extra }) };
  }
  async function close() {
    for (const instance of instances) {
      if (!instance.server.listening) continue;
      instance.server.close();
      await instance.close();
    }
    worker.close();
    await sql`DELETE FROM lobster_audit WHERE actor=${actor}`;
    await sql`DELETE FROM lobster_runtimes WHERE owner IN ${sql(users.map(u => u.id))}`;
    await sql.end();
  }
  return { sql, users, actor, start, scale, patch, close, busy: (value: boolean) => { busy = value; } };
}

integration('approval and run polling preserve idle time, a busy worker stays up and sleeping samples do not wake it', async () => {
  const { sql, users, start, scale, close, busy } = await fixture();
  const user = users[0];
  try {
    const { call, manager } = await start();
    await sql`UPDATE lobster_runtimes SET last_active=0,generation='new',checked=0 WHERE owner=${user.id}`;
    const poll = (path: string) => fetch(address(manager.server) + path, {
      headers: { authorization: 'Bearer ' + users[0].workerToken, [Observe.request]: Observe.enabled },
    });
    expect((await poll(Route.runs)).status).toBe(401);
    for (let i = 0; i < 3; i++) await call(0, Route.approvals);
    const [idle] = await sql`SELECT last_active FROM lobster_runtimes WHERE owner=${user.id}`;
    expect(Number(idle.last_active)).toBe(0);
    busy(true);
    await manager.tick(user);
    expect(scale).not.toHaveBeenCalled();
    busy(false);
    await sql`UPDATE lobster_runtimes SET last_active=0,checked=0 WHERE owner=${user.id}`;
    await manager.tick(user);
    expect(scale).toHaveBeenCalledWith(user.id, 0);
    const sample = await call(0, Route.approvals);
    expect(sample.value).toEqual([]);
    expect(Number(sample.sample)).toBeGreaterThan(0);
    expect((await call(0, Route.runs, undefined, true)).value).toEqual([]);
    expect((await call(0, Route.agent, undefined, true)).value.ready).toBe(false);
    expect(scale).toHaveBeenCalledOnce();
    const [row] = await sql`SELECT polls,sleeping_polls FROM lobster_runtimes WHERE owner=${user.id}`;
    expect(Number(row.polls)).toBe(6);
    expect(Number(row.sleeping_polls)).toBe(3);
  } finally { await close(); }
}, 20000);

integration('two controllers share startup slots and leave capacity for warm requests', async () => {
  const { sql, users, start, close, scale } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const cold: Promise<{ status: number }>[] = [];
  try {
    const a = await start(), b = await start();
    const ids = users.slice(0, 12).map(u => u.id);
    await sql`UPDATE lobster_runtimes SET sleeping=true,next_due=1 WHERE owner IN ${sql(ids)}`;
    scale.mockImplementation(async () => gate);
    cold.push(...ids.map((_, i) => (i % 2 ? a : b).call(i, Route.sessions)), a.call(0, Route.sessions));
    await vi.waitFor(() => expect(scale).toHaveBeenCalledTimes(3), { timeout: 4000 });
    const owner = scale.mock.calls[0][0];
    await b.manager.tick(users.find(u => u.id === owner)!);
    const warm = await Promise.all([a.call(13, Route.identity), b.call(13, Route.ready), a.call(12, Route.approvals)]);
    expect(warm.map(r => r.status)).toEqual([200, 200, 200]);
    expect(scale).toHaveBeenCalledTimes(3);
    release();
    expect((await Promise.all(cold)).every(r => r.status === 200)).toBe(true);
    expect(scale).toHaveBeenCalledTimes(12);
    expect(new Set(scale.mock.calls.map(([id]) => id)).size).toBe(12);
  } finally { release(); await Promise.allSettled(cold); await close(); }
}, 20000);

integration('a late wake cannot commit over a newer lease or admit a disabled account', async () => {
  const { sql, users, start, close, scale } = await fixture();
  try {
    const { call } = await start();
    const [first, second] = users;
    await sql`UPDATE lobster_runtimes SET sleeping=true WHERE owner IN (${first.id},${second.id})`;
    const newer = randomUUID();
    scale.mockImplementationOnce(async () => {
      await sql`UPDATE lobster_runtimes SET operation_id=${newer},generation='other' WHERE owner=${first.id}`;
    }).mockImplementationOnce(async () => {
      await sql`UPDATE lobster_accounts SET enabled=false WHERE owner=${second.id}`;
    });
    expect((await call(0, Route.sessions)).status).toBe(503);
    expect((await call(1, Route.sessions)).status).toBe(503);
    const [row] = await sql`SELECT generation,operation_id FROM lobster_runtimes WHERE owner=${first.id}`;
    expect(row).toMatchObject({ generation: 'other', operation_id: newer });
    expect(await sql`SELECT 1 FROM lobster_requests WHERE owner IN (${first.id},${second.id})`).toHaveLength(0);
  } finally { await close(); }
}, 20000);

integration('external success and audit rollback survive a restart without replaying the patch', async () => {
  const { sql, users, start, actor, patch, close, scale } = await fixture();
  const owner = users[0].id;
  const operationId = randomUUID();
  const payload = { operationId, endpoint, key: 'private-value' };
  const audit = center.audit;
  try {
    const a = await start();
    await sql`UPDATE lobster_runtimes SET sleeping=true,next_due=1 WHERE owner=${owner}`;
    // Fail only this final audit write. Keep the real PostgreSQL transaction and intent audit.
    const fault = vi.spyOn(center, 'audit').mockImplementation(async (tx, account, action, target) => {
      if (account === actor && action === Ops.provider) throw new Error('Audit unavailable');
      await audit(tx, account, action, target);
    });
    try {
      expect((await a.admin(Ops.provider, payload)).status).toBe(503);
    } finally { fault.mockRestore(); }
    expect((await sql`SELECT action FROM lobster_audit WHERE actor=${actor}`).map(row => row.action)).toEqual([Ops.intent]);
    expect(patch).toHaveBeenCalledWith(owner, { action: Ops.provider, endpoint, key: payload.key }, operationId);
    a.manager.server.close();
    await a.manager.close();
    const b = await start();
    const fleet: Fleet = (await b.call(13, Route.ops)).value;
    expect(JSON.stringify(fleet)).not.toContain(payload.key);
    expect(fleet.runtimes.find(r => r.owner === owner)).toMatchObject({
      endpoint: null, change: { operationId, state: ChangeState.review, endpoint },
    });
    expect((await b.admin(Ops.provider, payload)).status).toBe(409);
    expect((await b.admin(Ops.wake)).status).toBe(409);
    expect((await b.call(0, Route.sessions)).status).toBe(503);
    await b.manager.tick(users[0]);
    expect(scale).not.toHaveBeenCalled();
    expect((await b.admin(Ops.confirmApplied, { operationId: randomUUID() })).status).toBe(409);
    expect((await b.admin(Ops.confirmApplied, { operationId })).status).toBe(200);
    expect((await b.admin(Ops.provider, payload)).status).toBe(409);
    expect(patch).toHaveBeenCalledTimes(1);
    const [row] = await sql`SELECT endpoint,change_id FROM lobster_runtimes WHERE owner=${owner}`;
    expect(row).toMatchObject({ endpoint, change_id: null });
    expect((await b.admin(Ops.wake)).status).toBe(200);
  } finally { await close(); }
}, 20000);

integration('pending assignments pin the revision, block concurrent writers and never journal credentials', async () => {
  const { sql, users, start, actor, patch, close } = await fixture();
  const owner = users[0].id;
  const operationId = randomUUID();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let applying: Promise<{ status: number }> | undefined;
  try {
    const { admin, call } = await start();
    await sql`UPDATE lobster_runtimes SET sleeping=true WHERE owner=${owner}`;
    const data = { name: actor, endpoint, models: ['original'], key: 'temporary-secret' };
    expect((await admin(Catalog.save, data)).status).toBe(200);
    const [profile] = await sql`SELECT id,revision FROM lobster_providers WHERE name=${actor}`;
    patch.mockImplementationOnce(() => gate);
    applying = admin(Ops.assign, { ...profile, operationId });
    await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce());
    const [entry] = await sql`SELECT * FROM lobster_changes WHERE id=${operationId}`;
    expect(entry).toMatchObject({ state: ChangeState.applying, intent: { provider: profile.id, revision: 1 } });
    expect(JSON.stringify(entry)).not.toContain(data.key);
    expect((await call(0, Route.sessions)).status).toBe(503);
    expect((await admin(Ops.confirmNotApplied, { operationId })).status).toBe(409);
    expect((await admin(Catalog.save, { ...profile, ...data, models: ['updated'] })).status).toBe(409);
    expect((await admin(Catalog.remove, profile)).status).toBe(409);
    expect((await admin(Ops.resetProvider)).status).toBe(409);
    release();
    expect((await applying).status).toBe(200);
    expect((await admin(Ops.resetProvider)).status).toBe(200);
    expect((await admin(Ops.assign, { ...profile, operationId })).status).toBe(409);
    expect(patch).toHaveBeenCalledTimes(2);
    expect((await admin(Catalog.remove, profile)).status).toBe(200);
  } finally {
    release();
    await applying;
    await close();
  }
}, 20000);

integration('an abandoned wake is reclaimed after expiry and the old generation cannot accept traffic', async () => {
  const { sql, users, start, scale, close } = await fixture();
  const owner = users[0].id;
  try {
    const { call, admin } = await start();
    await sql`UPDATE lobster_runtimes SET sleeping=true,generation='old',waking=true,starting=true,
      operation_id=${randomUUID()},operation_until=clock_timestamp()-interval '1 second' WHERE owner=${owner}`;
    expect((await admin(Ops.resetProvider)).status).toBe(409);
    expect((await call(0, Route.sessions)).status).toBe(200);
    const [row] = await sql`SELECT * FROM lobster_runtimes WHERE owner=${owner}`;
    expect(row).toMatchObject({ waking: false, starting: false, sleeping: false, generation: 'new', operation_id: null });
    expect(scale).toHaveBeenCalledOnce();
  } finally { await close(); }
}, 20000);

integration('rejected patches unlock, uncertain and abandoned patches need explicit review', async () => {
  const { sql, users, start, patch, close } = await fixture();
  const owner = users[0].id;
  try {
    const { admin } = await start();
    await sql`UPDATE lobster_runtimes SET sleeping=true WHERE owner=${owner}`;
    patch.mockRejectedValueOnce(new PatchRejected()).mockRejectedValueOnce(new Error());
    const limits = { cpu: 500, memory: 768 };
    expect((await admin(Ops.quota, limits)).status).toBe(503);
    const operationId = randomUUID();
    expect((await admin(Ops.quota, { ...limits, operationId })).status).toBe(503);
    expect(patch).toHaveBeenCalledTimes(2);
    await sql`UPDATE lobster_changes SET state=${ChangeState.applying} WHERE id=${operationId}`;
    expect((await admin(Ops.confirmNotApplied, { operationId })).status).toBe(409);
    await sql`UPDATE lobster_changes SET created=clock_timestamp()-interval '1 minute' WHERE id=${operationId}`;
    expect((await admin(Ops.confirmNotApplied, { operationId })).status).toBe(200);
    expect((await admin(Ops.quota, limits)).status).toBe(200);
    expect((await admin(Ops.confirmApplied, { operationId })).status).toBe(409);
  } finally { await close(); }
}, 20000);
