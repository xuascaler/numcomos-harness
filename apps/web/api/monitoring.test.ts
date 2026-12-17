import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { BudgetField, type MonitorAlert, Pressure, Route, Scope, Severity } from '../contract';
import { Alert } from './alerts';
import { thresholds } from './monitoring';
import { platform } from './platform';
import { exporter } from './prometheus';
import { hash } from './tenants';

const database = process.env.TEST_DATABASE_URL;
const token = randomUUID(), metricsToken = randomUUID();
const owner = 'privateowner', team = 'private-department';
const users = [{id:owner, loginHash:hash(token), workerToken:randomUUID()}];

test('monitoring credentials are separate from user and runtime credentials, thresholds are bounded', () => {
  for (const bad of [token,users[0].workerToken,'short']) expect(() => exporter(bad,users)).toThrow();
  expect(thresholds()).toMatchObject({budgetPercent:80,lag:60});
  for (const invalid of [{ALERT_BUDGET_PERCENT:'101'},{ALERT_MODEL_QUEUE:'0'},{ALERT_LAG_SECONDS:'0.5'}]) {
    expect(() => thresholds(invalid)).toThrow();
  }
});

test.skipIf(!database)('private scrape, UTC billing, fresh queues, multi-scheduler delivery and recovery', async () => {
  const schema = 'monitor_' + randomUUID().replaceAll('-','');
  const admin = postgres(database!,{onnotice() {}});
  await admin`CREATE SCHEMA ${admin(schema)}`;
  const connection = new URL(database!);
  connection.searchParams.set('search_path',schema);
  const sql = postgres(connection.href,{onnotice() {}});
  const options = { database:connection.href, users, admins:[owner], idleMs:60000,
    thresholds:thresholds({ ALERT_BUDGET_PERCENT:'75', ALERT_MODEL_QUEUE:'4' }), webhook:'https://monitor.invalid' };
  const first = await platform({...options,metricsToken}), second = await platform(options);
  const [base,disabled] = await Promise.all([first,second].map(async instance => {
    instance.server.listen(0,'127.0.0.1');
    await once(instance.server,'listening');
    return 'http://127.0.0.1:' + (instance.server.address() as AddressInfo).port;
  }));
  const originalFetch = globalThis.fetch;
  const scrape = (credential:string, address = base, method = 'GET') =>
    originalFetch(address + Route.metrics,{method,headers:{authorization:'Bearer ' + credential}});
  const dashboard = async () => (await originalFetch(base + Route.ops,{headers:{authorization:'Bearer ' + token}})).json();
  try {
    expect((await scrape(metricsToken,disabled)).status).toBe(404);
    expect((await scrape(token)).status).toBe(401);
    expect((await scrape(metricsToken,base,'POST')).status).toBe(405);
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0,10);
    const rules = [
      {scope:Scope.team, name:team, members:[owner], monthTokens:100},
      {scope:Scope.user, name:owner, dayUsd:10},
      {scope:Scope.provider, name:'private-provider', dayTokens:100},
      {scope:Scope.enterprise, name:'', monthUsd:10},
    ];
    await sql`UPDATE lobster_policy SET rules=${sql.json(rules)} WHERE id=1`;
    await sql`INSERT INTO lobster_bills VALUES(${day},${owner},${team},'private-provider','private-model',70,5,8000000,1,0,0,0),
      ('2001-01-01',${owner},${team},'private-provider','private-model',1000,300,99000000,10,0,0,0)`;
    await sql`UPDATE lobster_runtimes SET metrics=${sql.json({queue:{queued:4},running:2,review:1})},
      checked=${now},next_due=${now-61000},sleeping=false WHERE owner=${owner}`;
    const response = await scrape(metricsToken);
    expect(response.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    const body = await response.text();
    expect(body).toContain('lobster_alerts{kind="budget"} 4\n');
    expect(body).toContain('lobster_alerts{kind="backlog"} 2\n');
    expect(body).toContain('lobster_model_tokens{period="month"} 75\n');
    expect(body).toContain('lobster_model_cost_usd{period="day"} 8\n');
    for (const secret of [token,metricsToken,team,owner,'private-model','private-provider']) expect(body).not.toContain(secret);
    const panel = (await dashboard()).monitor;
    expect(panel.alerts).toHaveLength(6);
    expect(panel.alerts).toContainEqual(expect.objectContaining({name:team,field:BudgetField.monthTokens,value:75}));
    expect(panel.enabled).toBe(true);
    expect(await sql`SELECT * FROM lobster_requests`).toHaveLength(0);
    type Event = MonitorAlert & {status:string};
    const sent: Event[] = [];
    let fail = true;
    vi.spyOn(console,'error').mockImplementation(() => {});
    vi.stubGlobal('fetch',vi.fn(async (_:string,init:RequestInit) => {
      const event = JSON.parse(String(init.body));
      sent.push(event);
      return new Response(null,{status:fail && event.field===Pressure.lag ? 503 : 204});
    }));
    await Promise.all([first.report(now),second.report(now)]);
    expect(sent).toHaveLength(6);
    expect(new Set(sent.map(row=>row.id)).size).toBe(6);
    expect(JSON.stringify(sent)).not.toContain(team);
    expect(JSON.stringify(sent)).not.toContain(owner);
    expect((await dashboard()).monitor.pending).toBe(1);
    await first.report(now+1000);
    expect(sent).toHaveLength(6);
    fail = false;
    await sql`UPDATE lobster_runtimes SET checked=${now+61000}`;
    await sql`UPDATE lobster_bills SET input=95 WHERE day=${day}`;
    await second.report(now+61000);
    expect(sent.slice(6).map(a=>a.field).sort()).toEqual([Pressure.lag,BudgetField.monthTokens,BudgetField.dayTokens].sort());
    expect(sent.slice(6).every(item=>item.severity===Severity.critical)).toBe(true);
    await sql`UPDATE lobster_runtimes SET paused=true,checked=0`;
    await sql`UPDATE lobster_policy SET rules='[]'`;
    await Promise.all([first.report(now+62000),second.report(now+62000)]);
    expect(sent.filter(a=>a.status===Alert.resolved)).toHaveLength(6);
    expect(await sql`SELECT * FROM lobster_ops_alerts`).toHaveLength(0);
    expect((await dashboard()).monitor.alerts).toEqual([]);
  } finally {
    vi.unstubAllGlobals(); vi.restoreAllMocks();
    first.server.close(); second.server.close();
    await Promise.all([first.close(),second.close(),sql.end()]);
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    await admin.end();
  }
},30000);
