import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test } from 'vitest';

import { LocalPage } from '../../../src/shared/localWeb/constants';
import { ManagedWeb as M } from '../../../src/shared/localWeb/managed';
import { Management, Route } from '../contract';
import { migratePlatform } from './cutover';
import { platform } from './platform';
import { hash } from './tenants';

async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

test.skipIf(!process.env.TEST_DATABASE_URL)('managed sessions own one runtime, reject forged routing and log out offline', async () => {
  const database = process.env.TEST_DATABASE_URL!;
  const sql = postgres(database);
  const secret = () => randomBytes(24).toString('hex');
  const id = 'managed' + secret().slice(0, 8);
  const other = id + 'b';
  const invite = secret(), second = secret();
  const users = [id, other].map((owner, i) => ({ id: owner, workerToken: secret(), loginHash: hash(i ? second : invite) }));
  const scale: string[] = [];
  const worker = createServer((req, res) => {
    const owner = req.headers[M.Owner];
    const tenant = users.find(row => row.id === owner);
    if (!tenant || req.headers.authorization !== 'Bearer ' + tenant.workerToken) return res.writeHead(401).end();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === M.Runtime) {
      return res.end(JSON.stringify({ owner, generation: owner, busy: false, due: null }));
    }
    res.setHeader('Set-Cookie', 'private=worker');
    res.setHeader('X-File-Version', 'version');
    res.end(JSON.stringify({ owner, generation: req.headers[M.Generation], binding: req.headers[M.Binding],
      cookie: req.headers.cookie, path: req.url, method: req.method, agent: req.headers['x-lobster-agent'] }));
  });
  const workerPort = await listen(worker);
  const placeholder = createServer();
  const port = await listen(placeholder);
  placeholder.close();
  const origin = 'http://127.0.0.1:' + port;
  const app = await platform({ database, users, reserved: [id], admins: [other], managedOrigin: origin, idleMs: 60000,
    address: () => 'http://127.0.0.1:' + workerPort, scale: async (user, n) => { scale.push(user + '/' + n); } });
  const send = (path: string, cookie = '', data?: object, headers: Record<string, string> = {}, method = data ? 'POST' : 'GET') =>
    fetch(origin + path, { method, headers: { origin, cookie, ...headers }, body: JSON.stringify(data), redirect: 'manual' });
  const login = async (token: string) => {
    const res = await send(M.Login, '', { token });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie()[0];
    expect(cookie).toContain('Secure; HttpOnly; SameSite=Lax');
    return cookie.split(';')[0];
  };
  try {
    await listen(app.server, port);
    await expect(platform({ users, database, idleMs: 60000 })).rejects.toThrow('separate accounts');
    expect((await send('/')).headers.get('location')).toBe(M.Login);
    expect((await send(LocalPage.ModelSetup)).headers.get('location')).toBe(M.Login + '?next=' + encodeURIComponent(LocalPage.ModelSetup));
    expect(await (await send(M.Login + '?next=https://elsewhere.test')).text()).not.toContain('elsewhere.test');
    expect((await send('/api/workspaces')).status).toBe(401);
    expect((await send(M.Login, '', { token: invite })).status).toBe(401);
    const registration = { invite, label: 'Member' };
    const created = await send(M.Register, '', registration);
    expect(created.status).toBe(201);
    expect((await send(M.Register, '', registration)).status).toBe(401);
    expect(await app.dispatch(4, () => {})).toBe(0);
    expect(scale).toEqual([]);
    const { token } = await created.json();
    const [cookie, another] = await Promise.all([login(token), login(token)]);
    expect(scale).toEqual([id + '/1']);
    const b = await login(second);
    for (const path of [Route.users, Route.ops, Route.resources]) {
      expect((await send(path, cookie)).status).toBe(403);
      expect((await send(path, b)).status).toBe(200);
    }
    expect((await send(M.Center, b)).status).toBe(200);
    const internal = { authorization: 'Bearer ' + users[0].workerToken, [M.Owner]: id };
    const reserve = await send(Route.reservation, '', {
      provider: 'mock', model: 'test', input: 1000, output: 500, price: { input: 1, output: 2 },
    }, internal);
    expect(reserve.status).toBe(200);
    const call = await reserve.json();
    expect((await send(Route.settlement, '', { id: call.id, input: 50, output: 25, failed: false }, internal)).status).toBe(204);
    await sql`UPDATE lobster_runtimes SET metrics='{}'::jsonb WHERE owner=${id}`;
    const report = await (await send(Route.ops, b)).json();
    expect(report.runtimes.find((row: { owner: string }) => row.owner === id).metrics.usage)
      .toEqual([{ model: 'test', input: 50, output: 25, calls: 1, usd: 0.0001 }]);
    const skill = { slug: id, version: '1.0.0', content: 'Managed instructions' };
    const change = (action: string, value: string, owner: string) =>
      send(Route.skills, value, { ...skill, action }, { 'x-lobster': '1', [M.Account]: owner });
    expect((await change(Management.publish, cookie, id)).status).toBe(403);
    expect((await change(Management.publish, b, id)).status).toBe(401);
    expect((await change(Management.publish, b, other)).status).toBe(200);
    expect((await change(Management.install, cookie, id)).status).toBe(200);
    const policy = (index: number) => send(M.Policy, '', undefined, {
      authorization: 'Bearer ' + users[index].workerToken, [M.Owner]: users[index].id,
    }).then(response => response.json());
    expect((await send(M.Policy, cookie)).status).toBe(401);
    expect(await policy(0)).toMatchObject({ owner: id, skills: [{ ...skill, digest: hash(skill.content) }] });
    expect((await policy(1)).skills).toEqual([]);
    expect((await change(Management.retire, b, other)).status).toBe(200);
    expect((await policy(0)).skills).toEqual([]);
    expect((await send(M.Refresh, cookie, {})).status).toBe(200);
    expect((await send(M.Refresh, cookie, {}, { origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await send(M.Runtime, cookie)).status).toBe(404);
    expect((await send('/api/workspaces', b, undefined, { [M.Account]: id })).status).toBe(403);
    const path = '/api/agent/sessions/example?account=other';
    const result = await send(path, cookie, {}, { [M.Owner]: other, [M.Generation]: other,
      [M.Binding]: 'fake', authorization: 'Bearer fake', 'x-lobster-agent': 'main' }, 'PATCH');
    expect(await result.json()).toEqual({ path, owner: id, generation: id, binding: hash(cookie.split('=')[1]),
      agent: 'main', method: 'PATCH' });
    expect(result.headers.get('x-file-version')).toBe('version');
    expect(result.headers.has('set-cookie')).toBe(false);
    expect((await (await send('/api/workspaces', b)).json()).owner).toBe(other);
    await sql`UPDATE lobster_sessions SET expires=now() WHERE owner=${other}`;
    expect((await send(M.Refresh, b, {})).status).toBe(401);
    worker.close();
    expect((await send(M.Logout, cookie, {})).status).toBe(200);
    expect((await send('/api/workspaces', cookie)).status).toBe(401);
    expect((await (await send(M.Session, another)).json()).authenticated).toBe(true);
  } finally {
    app.drain();
    app.server.close();
    worker.close();
    await app.close();
    await sql`DELETE FROM lobster_runtimes WHERE owner IN ${sql([id, other])}`;
    await sql`DELETE FROM lobster_skills WHERE slug=${id}`;
    await sql`DELETE FROM lobster_model_calls WHERE owner=${id}`;
    await sql`DELETE FROM lobster_bills WHERE owner=${id}`;
    await sql.end();
  }
}, 30000);

test.skipIf(!process.env.TEST_DATABASE_URL)('offline cutover is atomic, preserves enterprise state and expires sessions', async () => {
  const schema = 'offline' + randomBytes(8).toString('hex');
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const admin = postgres(url.href, { onnotice: () => {} });
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path', schema);
  const sql = postgres(url.href, { onnotice: () => {} });
  const users = [{ id: schema, loginHash: hash(schema), workerToken: randomBytes(24).toString('hex') }];
  try {
    expect((await sql`SELECT current_schema() AS name`)[0].name).toBe(schema);
    const app = await platform({ database: url.href, users, admins: [schema], idleMs: 60000 });
    await app.close();
    await sql`ALTER TABLE lobster_runtimes DROP COLUMN managed_web`;
    await sql`UPDATE lobster_runtimes SET selected='test',paused=true,generation='old'`;
    await sql`INSERT INTO lobster_skills(slug,version,content,digest,publisher) VALUES('corp','1.0.0','x',${hash('x')},${schema})`;
    await sql`INSERT INTO lobster_installs VALUES(${schema},'corp','1.0.0')`;
    await sql`UPDATE lobster_policy SET revision=7`;
    await sql`INSERT INTO lobster_sessions VALUES('old',${schema},now()+interval '1 day')`;
    await sql`INSERT INTO lobster_requests VALUES(gen_random_uuid(),${schema},now()+interval '1 day')`;
    await expect(migratePlatform(sql, ['wrong'])).rejects.toThrow('owner list');
    await expect(migratePlatform(sql, [schema])).rejects.toThrow('active work');
    expect(await sql`SELECT 1 FROM lobster_sessions`).toHaveLength(1);
    await sql`DELETE FROM lobster_requests`;
    expect(await migratePlatform(sql, [schema])).toBe(1);
    expect(await migratePlatform(sql, [schema])).toBe(0);
    expect(await sql`SELECT 1 FROM lobster_sessions`).toHaveLength(0);
    expect(await sql`SELECT selected,paused,admin,slug,revision,managed_web,generation,sleeping FROM lobster_runtimes
      JOIN lobster_accounts USING(owner) JOIN lobster_installs USING(owner) CROSS JOIN lobster_policy`).toMatchObject([
      { selected: 'test', paused: true, admin: true, slug: 'corp', revision: 7, managed_web: true, generation: null, sleeping: true },
    ]);
    const managed = await platform({ database: url.href, users, managedOrigin: 'https://example.test', idleMs: 60000 });
    await managed.close();
  } finally {
    await sql.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    await admin.end();
  }
}, 30000);
