import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Route, Scope } from '../contract';
import { validateRules } from './budgets';
import { claimBatch } from './dispatch';
import { modelGateway, usageReader } from './modelGateway';
import { platform } from './platform';
import { hash } from './tenants';

const database = process.env.TEST_DATABASE_URL;

test('billing rules validate scopes, membership, positive limits and UTC metering', () => {
  const team = { name: 'Engineering', scope: Scope.team, members: ['amy'], monthUsd: 5 };
  expect(validateRules([team], ['amy'])).toBe(true);
  for (const invalid of [{ parallel: -1 }, { dayUsd: 0 }, { dayTokens: 1.5 }, { other: 1 }, { members: ['absent'] }]) {
    expect(validateRules([{ ...team, ...invalid }], ['amy'])).toBe(false);
  }
  expect(validateRules([team, { ...team, name: 'Sales' }], ['amy'])).toBe(false);
  const reader = usageReader(true);
  for (const part of ['data: {"us','age":{"prompt_tokens":9,','"completion_tokens":2}}\r\n\ndata: [DONE]\n']) reader.push(Buffer.from(part));
  expect(reader.finish()).toEqual({ input: 9, output: 2 });
});

test.skipIf(!database)('two schedulers skip dormant accounts and claim each due runtime once', async () => {
  const prefix = 'batch' + Date.now();
  const users = Array.from({ length: 20 }, (_, i) => ({ id: prefix + i, loginHash: hash(randomUUID()), workerToken: randomUUID() }));
  const ids = users.map(u => u.id);
  const service = await platform({ users, database: database!, idleMs: 60000 });
  const sql = postgres(database!);
  try {
    await sql`UPDATE lobster_runtimes SET sleeping=true WHERE owner IN ${sql(ids)}`;
    await sql`UPDATE lobster_runtimes SET next_due=0 WHERE owner IN ${sql(ids.slice(0, 6))}`;
    await sql`UPDATE lobster_runtimes SET paused=true WHERE owner=${ids[0]}`;
    const batches = await Promise.all([claimBatch(sql, ids, 3, true), claimBatch(sql, ids, 3, true)]);
    expect(batches.every(b => b.length <= 3)).toBe(true);
    expect(batches.flat().map(l => l.row.owner).sort()).toEqual(ids.slice(1, 6));
    expect(await claimBatch(sql, ids, 3, true)).toEqual([]);
    await sql`UPDATE lobster_runtimes SET operation_until=now()-interval '2 seconds' WHERE owner=${ids[1]}`;
    expect((await claimBatch(sql, ids, 3, true)).map(l => l.row.owner)).toEqual([ids[1]]);
    const now = Date.now();
    await sql`UPDATE lobster_runtimes SET prewarm_at=${now-1000} WHERE owner IN ${sql([ids[0],ids[6]])}`;
    expect(await claimBatch(sql, ids, 3, true)).toEqual([]);
    const hot = await claimBatch(sql, ids, 3, true, 60000);
    expect(hot.map(l => l.row.owner)).toEqual([ids[6]]);
    expect(Number(hot[0].row.warm_until)).toBeGreaterThan(now + 300000);
  } finally {
    await sql`DELETE FROM lobster_runtimes WHERE owner IN ${sql(ids)}`;
    await service.close();
    await sql.end();
  }
});

test.skipIf(!database)('worker tokens, shared reservations, receipt replay and the real HTTP gateway', async () => {
  const prefix = 'budget' + Date.now();
  const [a,b] = [0,1].map(n => prefix + n);
  const users = [a,b].map(id => ({ id, loginHash: hash(id + prefix), workerToken: randomUUID() }));
  const options = { users, database: database!, idleMs: 60000, admins: [a] };
  const first = await platform(options), second = await platform(options);
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data.stream_options?.include_usage || data.max_tokens !== 32) { res.writeHead(400).end(); return; }
    res.end('data: {"usage":{"prompt_tokens":11,"completion_tokens":4}}\n\ndata: [DONE]\n\n');
  });
  const [base, other, upstream] = await Promise.all([first.server, second.server, mock].map(async server => {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }));
  const model = 'demo';
  const gateway = await modelGateway({ control: base, owner: a, token: users[0].workerToken,
    primary: { endpoint: upstream, key: 'demo', provider: prefix }, output: 32, prices: { demo: { input: 1, output: 2 } } });
  const policy = (actor: string, body?: object) => fetch(base + Route.resources, { method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + actor + prefix }, body: JSON.stringify(body) });
  const read = async () => (await policy(a)).json();
  const original = await read();
  const rule = { scope: Scope.team, name: prefix, members: [a,b], parallel: 1, dayTokens: 500, monthUsd: 1 };
  const rules = [...original.rules, rule];
  const reserve = { provider: prefix, model, price: { input: 1, output: 2 }, input: 120, output: 30 };
  const call = (i: number, data: object, route: string = Route.reservation) => fetch((i ? other : base) + route, {
    method: 'POST', headers: { 'x-runtime-owner': users[i].id, authorization: 'Bearer ' + users[i].workerToken },
    body: JSON.stringify(data),
  });
  try {
    expect((await policy(b)).status).toBe(403);
    expect((await policy(a, { rules, revision: original.revision })).status).toBe(200);
    expect((await policy(a, { rules, revision: original.revision })).status).toBe(409);
    expect((await fetch(base + Route.reservation, { method: 'POST', headers: { 'x-runtime-owner': a,
      authorization: 'Bearer ' + a + prefix }, body: JSON.stringify(reserve) })).status).toBe(401);
    const race = await Promise.all([call(0,reserve),call(1,reserve)]);
    expect(race.map(r => r.status).sort()).toEqual([200,429]);
    const i = race.findIndex(r => r.ok);
    const { id } = await race[i].json();
    const receipt = { id, input: 30, output: 5, failed: false };
    await call(1-i, receipt, Route.settlement);
    expect((await call(1-i, reserve)).status).toBe(429);
    for (let n=0; n<2; n++) expect((await call(i, receipt, Route.settlement)).status).toBe(204);
    expect((await call(0, { ...reserve, input: 450 })).status).toBe(402);
    expect((await call(0, { ...reserve, price: null })).status).toBe(402);
    const response = await fetch(gateway.endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + gateway.key },
      body: JSON.stringify({ model, messages: [], stream: true }) });
    expect(await response.text()).toContain('[DONE]');
    for (let n=0;n<20 && (await read()).active.length;n++) await new Promise(resolve => setTimeout(resolve, 20));
    const report = await read();
    const rows = report.bills.filter((r: { team: string }) => r.team === prefix);
    expect(rows.reduce((sum: number, row: { input: number }) => sum+row.input,0)).toBe(41);
    expect(rows.reduce((sum: number, row: { usd: number }) => sum+row.usd,0)).toBeCloseTo(0.000059,8);
    expect(JSON.stringify(report)).not.toContain(users[0].workerToken);
  } finally {
    const current = await read();
    await policy(a, { rules: original.rules, revision: current.revision });
    gateway.close(); mock.close(); first.server.close(); second.server.close();
    await Promise.all([first.close(),second.close()]);
  }
},20000);

test('fallback applies only to opted-in models after a definite refusal and bills each attempt once', async () => {
  const request = globalThis.fetch;
  const primary = 'https://primary.invalid/completions', backup = 'https://standby.invalid/completions';
  const gateway = await modelGateway({ control:'http://control.invalid', owner:'alice', token:'local', output:16,
    primary:{endpoint:primary,key:'first',provider:'main'}, prices:{},
    fallback:{endpoint:backup,key:'second',provider:'standby',models:['selected','uncertain']} });
  const attempts: string[] = [];
  const receipts: boolean[] = [];
  const spy = vi.spyOn(globalThis,'fetch').mockImplementation(async (url,init) => {
    const path = String(url);
    const data = JSON.parse(String(init?.body));
    if (path.endsWith(Route.reservation)) return Response.json({id:randomUUID(), capped:false});
    if (path.endsWith(Route.settlement)) { receipts.push(data.failed); return new Response(null,{status:204}); }
    attempts.push(path);
    if (data.model === 'uncertain') throw new Error('connection closed');
    if (path === primary) return new Response(null,{status:503});
    if (new Headers(init?.headers).get('authorization') !== 'Bearer second') return new Response(null,{status:401});
    return Response.json({usage:{prompt_tokens:7,completion_tokens:1}});
  });
  const send = async (model: string, values = {}) => (await request(gateway.endpoint, {method:'POST',
    headers:{authorization:'Bearer ' + gateway.key}, body:JSON.stringify({model,messages:[],...values})})).status;
  try {
    expect(await send('selected',{max_tokens:4096,max_completion_tokens:1})).toBe(400);
    expect(await send('selected')).toBe(200);
    expect(await send('selected')).toBe(200);
    expect(await send('other')).toBe(503);
    expect(await send('uncertain')).toBe(502);
    expect(attempts).toEqual([primary,backup,backup,primary,primary]);
    expect(receipts).toEqual([true,false,false,true,true]);
  } finally { spy.mockRestore(); gateway.close(); }
});
