import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

import { type Fleet, Observe, Pressure, Route, Scope, Severity } from '../contract.ts';

const env = process.env;
const count = Number(env.DRILL_REQUESTS), concurrency = Number(env.DRILL_CONCURRENCY);
if (!/^lobster-drill-[a-f0-9]{12}$/.test(env.DRILL_NAMESPACE ?? '') ||
  !Number.isInteger(count) || count < 1 || count > 10000 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64 ||
  new URL(env.DATABASE_URL!).hostname !== 'drill-postgres' || !env.DRILL_LOGIN || !env.METRICS_TOKEN) {
  throw new Error('Use the isolated rehearsal manifest');
}
const users = JSON.parse(env.PLATFORM_USERS!);
const owner = 'probe';
assert(users.length === 1 && users[0].id === owner);
const generation = randomUUID();
const workerToken = users[0].workerToken;
const origin = 'http://lobster-api:8080';
let polls = 0, delayed = false, unavailable = false;

// Only the simulated tenant in this Job is affected by injected faults.
const worker = createServer((req,res) => {
  if (req.headers.authorization !== 'Bearer ' + workerToken || req.headers['x-runtime-owner'] !== owner) {
    res.writeHead(403).end(); return;
  }
  res.setHeader('content-type','application/json');
  if (req.url === Route.control) {
    if (req.method === 'POST') {
      if (unavailable) { res.writeHead(503).end(); return; }
      polls++;
    }
    res.end(JSON.stringify({owner,generation,busy:false,due:delayed ? Date.now()-90000 : null,
      metrics:{model:'drill',models:['drill'],queue:{queued:0,active:0,limit:1},running:0,review:0}}));
    return;
  }
  if (req.url === Route.agent && req.headers['x-runtime-generation'] === generation) {
    res.end(JSON.stringify({ready:true,active:0,probe:generation})); return;
  }
  res.writeHead(404).end();
});
function call(path: string, token = env.DRILL_LOGIN, data?: object) {
  return fetch(origin+path,{method:data?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json',
      ...(path === Route.agent ? {[Observe.request]:Observe.enabled} : {}),
      ...(token === workerToken ? {'x-runtime-owner':owner} : {})},
    body:data ? JSON.stringify(data) : undefined});
}
async function expectStatus(path: string, token: string, data: object, status: number) {
  const res = await call(path,token,data);
  const text = await res.text();
  assert.equal(res.status,status,path);
  return text ? JSON.parse(text) : {};
}
async function until(label: string, check: (data: Fleet) => boolean, timeout = 65000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const response = await call(Route.ops);
      const data: Fleet = await response.json();
      if (response.ok && check(data)) {
        console.log(JSON.stringify({check:label,schedulers:data.services?.schedulers,polls,failed:data.dispatch?.faults}));
        return;
      }
    } catch { /* The test control service may still be starting. */ }
    await wait(1000);
  }
  throw new Error('Drill timed out at ' + label);
}
async function load(phase: string) {
  let next = 0, errors = 0;
  const times: number[] = [];
  const begin = performance.now();
  async function run() {
    while (next++ < count) {
      const start = performance.now();
      try {
        const res = await call(Route.agent);
        const data = await res.json();
        if (!res.ok || data.probe !== generation) errors++;
      } catch { errors++; }
      times.push(performance.now()-start);
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,count)},run));
  const elapsed = performance.now() - begin;
  times.sort((a,b)=>a-b);
  const percentile = (p: number) => Math.ceil(times[Math.ceil(p * times.length)-1]);
  console.log(JSON.stringify({phase,count,concurrency,errors,rps:Math.round(1000*count/elapsed),
    p50_ms:percentile(0.5),p95_ms:percentile(0.95),p99_ms:percentile(0.99)}));
  assert.equal(times.length,count);
  assert.equal(errors,0,'Drill load included failed requests');
}

async function budget() {
  const policy = await (await call(Route.resources)).json();
  assert.deepEqual(policy.rules,[]);
  const rule = {scope:Scope.enterprise,name:'',dayTokens:100};
  await expectStatus(Route.resources,env.DRILL_LOGIN!,{revision:policy.revision,rules:[rule]},200);
  const data = {provider:'synthetic',model:'probe',price:null,input:70,output:20};
  const {id} = await expectStatus(Route.reservation,workerToken,data,200);
  await expectStatus(Route.settlement,workerToken,{id,input:70,output:20,failed:false},204);
  await expectStatus(Route.reservation,workerToken,data,402);
  await until('budget-warning',d=>!!d.monitor?.alerts.some(a=>a.severity===Severity.warning));
  await expectStatus(Route.resources,env.DRILL_LOGIN!,{revision:policy.revision+1,rules:[]},200);
}
const startScheduler = () => spawn(process.execPath,['/app/control.mjs','--scheduler'],{stdio:'inherit'});
let local: ChildProcess | undefined;
try {
  worker.listen(8081,'0.0.0.0');
  await once(worker,'listening');
  await until('baseline-ready',d=>d.services?.schedulers===1 && d.services.controls===2 && polls>0,120000);
  local = startScheduler();
  await until('two-schedulers',d=>d.services?.schedulers===2);
  await load('baseline');
  await budget();
  const exited = once(local,'exit');
  assert(local.kill('SIGKILL')); // Only our child. The standalone scheduler must continue polling.
  await exited;
  const before = polls;
  await load('scheduler-loss');
  await until('standby-active',d=>d.services?.schedulers===1 && polls>before);
  delayed = true;
  await until('backlog',d=>!!d.monitor?.alerts.some(a=>a.field===Pressure.lag));
  // The load balancer may select a different control replica with a cached sample.
  await wait(5100);
  const metrics = await call(Route.metrics,env.METRICS_TOKEN);
  assert(metrics.ok && (await metrics.text()).includes('lobster_alerts{kind="backlog"} 1'));
  unavailable = true;
  await until('runtime-failure',d=>d.dispatch?.faults===1);
  delayed = false;
  unavailable = false;
  local = startScheduler();
  await until('recovered',d=>d.services?.schedulers===2 && d.dispatch?.faults===0 && d.monitor?.alerts.length===0);
  await load('recovered');
  console.log(JSON.stringify({result:'passed',requests:count*3}));
} finally {
  if (local && !local.killed) local.kill('SIGTERM');
  worker.close();
  worker.closeAllConnections();
}
