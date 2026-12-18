import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import type postgres from 'postgres';

import { type Bill, BudgetField, type BudgetRule, matchesRule, type Resources, Scope } from '../contract';
import { audit, input, Invalid } from './center';

type Tx = postgres.TransactionSql;
type Reply = (status: number, data?: object) => void;
type Policy = { revision: number; rules: BudgetRule[] };
type Price = { input: number; output: number };
type Charge = { owner: string; team: string; provider: string; model: string; day: string; price: Price | null;
  input: number; output: number; micros: number; media?: boolean };
const name = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256 && !/[\r\n]/.test(v);
const amount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
const priced = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100000;
const stamp = () => new Date().toISOString().slice(0, 10);

export async function provisionBudgets(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_policy(id integer PRIMARY KEY,revision integer NOT NULL,rules jsonb NOT NULL)`;
  await tx`INSERT INTO lobster_policy VALUES(1,0,'[]') ON CONFLICT DO NOTHING`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_model_calls(id uuid PRIMARY KEY,owner text NOT NULL,team text NOT NULL,
    provider text NOT NULL,spec jsonb NOT NULL,expires timestamptz NOT NULL,settled boolean NOT NULL DEFAULT false)`;
  await tx`CREATE INDEX IF NOT EXISTS model_expiry ON lobster_model_calls(expires)`;
  await tx`ALTER TABLE lobster_model_calls ADD COLUMN IF NOT EXISTS measured_at timestamptz,
    ADD COLUMN IF NOT EXISTS actual_input bigint, ADD COLUMN IF NOT EXISTS actual_output bigint`;
  await tx`CREATE INDEX IF NOT EXISTS model_usage_time ON lobster_model_calls(measured_at) WHERE measured_at IS NOT NULL`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_bills(day text,owner text,team text,provider text,model text,
    input bigint NOT NULL,output bigint NOT NULL,micros bigint NOT NULL,calls bigint NOT NULL,
    estimated bigint NOT NULL,failures bigint NOT NULL,unpriced bigint NOT NULL,
    PRIMARY KEY(day,owner,team,provider,model))`;
}

export function validateRules(data: unknown, owners: string[]): data is BudgetRule[] {
  if (!Array.isArray(data) || data.length > 512) return false;
  const keys = new Set<string>(), members = new Set<string>();
  const fields = Object.values(BudgetField);
  for (const rule of data) {
    if (!rule || !Object.values(Scope).includes(rule.scope)
      || Object.keys(rule).some(k => !['scope','name','members',...fields].includes(k))
      || (rule.scope === Scope.enterprise ? rule.name !== '' : !name(rule.name))
      || (rule.scope === Scope.user && !owners.includes(rule.name))) return false;
    const key = JSON.stringify([rule.scope,rule.name]);
    if (keys.has(key)) return false;
    keys.add(key);
    if (rule.scope === Scope.team) {
      if (!Array.isArray(rule.members) || !rule.members.length) return false;
      for (const id of rule.members) {
        if (!owners.includes(id) || members.has(id)) return false;
        members.add(id);
      }
    } else if (rule.members !== undefined) return false;
    for (const field of fields) {
      const v = rule[field];
      if (v === undefined) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 ||
        (field === BudgetField.dayUsd || field === BudgetField.monthUsd
          ? v > 1e8 || v < 0.000001 : !Number.isSafeInteger(v))) return false;
    }
  }
  return true;
}

async function updateBill(tx: Tx, row: Charge, calls: number, estimated: number, failures: number, unpriced: number) {
  await tx`INSERT INTO lobster_bills AS b VALUES(${row.day},${row.owner},${row.team},${row.provider},${row.model},
    ${row.input},${row.output},${row.micros},${calls},${estimated},${failures},${unpriced})
    ON CONFLICT(day,owner,team,provider,model) DO UPDATE SET input=b.input+excluded.input,
      output=b.output+excluded.output,micros=b.micros+excluded.micros,calls=b.calls+excluded.calls,
      estimated=b.estimated+excluded.estimated,failures=b.failures+excluded.failures,unpriced=b.unpriced+excluded.unpriced`;
}

function scopeFilter(tx: Tx, rule: BudgetRule) {
  switch (rule.scope) {
    case Scope.enterprise: return tx`true`;
    case Scope.team: return tx`team=${rule.name}`;
    case Scope.user: return tx`owner=${rule.name}`;
    case Scope.provider: return tx`provider=${rule.name}`;
  }
}

async function allow(tx: Tx, rule: BudgetRule, row: Charge) {
  const filter = scopeFilter(tx, rule);
  if (rule.parallel) {
    const [active] = await tx`SELECT count(*) AS n FROM lobster_model_calls
      WHERE NOT settled AND expires>now() AND ${filter}`;
    if (Number(active.n) >= rule.parallel) return 429;
  }
  if (!(rule.dayTokens || rule.monthTokens || rule.dayUsd || rule.monthUsd)) return 200;
  if (!row.price && (rule.monthUsd || rule.dayUsd)) return 402;
  const [bill] = await tx`SELECT sum(input+output) AS tokens,sum(micros) AS cost,
    sum(input+output) FILTER (WHERE day=${row.day}) AS today,sum(micros) FILTER (WHERE day=${row.day}) AS spent
    FROM lobster_bills WHERE day>=${row.day.slice(0, 7)} AND day<${row.day.slice(0, 7) + '-99'} AND ${filter}`;
  const tokens = row.input + row.output;
  return (rule.dayTokens && Number(bill.today) + tokens > rule.dayTokens)
    || (rule.monthTokens && Number(bill.tokens) + tokens > rule.monthTokens)
    || (rule.dayUsd && Number(bill.spent) + row.micros > Math.round(rule.dayUsd * 1000000))
    || (rule.monthUsd && Number(bill.cost) + row.micros > Math.round(rule.monthUsd * 1000000)) ? 402 : 200;
}

// Reserve before contacting a provider. Concurrent controllers lock only matching policy scopes.
export async function reserve(tx: Tx, owner: string, data: Record<string, unknown>, mediaMicros?: number) {
  const { provider, model, input, output } = data;
  const price = data.price as Price | null;
  const media = mediaMicros !== undefined;
  if (!name(provider) || !name(model) || !amount(input) || !amount(output) || (!media && output === 0) ||
    (media && (!amount(mediaMicros) || input !== 0 || output !== 0)) ||
    (price !== null && (!priced(price?.input) || !priced(price?.output)))) return { status: 400 };
  if (!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${owner} AND enabled FOR SHARE`).length) return { status: 403 };
  const [{ rules }] = await tx<Policy[]>`SELECT rules FROM lobster_policy WHERE id=1 FOR SHARE`;
  const team = rules.find(rule => rule.scope === Scope.team && rule.members?.includes(owner))?.name ?? '';
  const row: Charge = { owner, provider, team, model, day: stamp(), input, output,
    price: price && { input: price.input, output: price.output },
    micros: mediaMicros ?? (price ? Math.ceil(input * price.input + output * price.output) : 0),
    ...(media && { media: true }) };
  const matched = rules.filter(rule => matchesRule(rule, row));
  for (const rule of matched) {
    await tx`SELECT pg_advisory_xact_lock(185320619,hashtext(${JSON.stringify([rule.scope, rule.name])}))`;
    const status = await allow(tx, rule, row);
    if (status !== 200) return { status };
  }
  const id = randomUUID();
  await tx`INSERT INTO lobster_model_calls(id,owner,team,provider,spec,expires)
    VALUES(${id},${owner},${team},${provider},${tx.json(row)},
      CASE WHEN ${media} THEN 'infinity'::timestamptz ELSE clock_timestamp()+interval '210 seconds' END)`;
  await updateBill(tx, row, 1, 1, 0, Number(!price));
  return { status: 200, id, capped: matched.some(r => r.dayTokens || r.monthTokens || r.dayUsd || r.monthUsd) };
}

// Only the durable queue may settle fixed-price jobs. A model receipt cannot refund them.
export async function finishMedia(tx: Tx, owner: string, id: string, charged: boolean, failed: boolean) {
  const [call] = await tx<{ spec: Charge }[]>`UPDATE lobster_model_calls SET settled=true,expires=now()
    WHERE owner=${owner} AND id=${id} AND NOT settled AND spec ? 'media' RETURNING spec`;
  if (!call) throw new Error('Missing media reservation');
  await updateBill(tx, { ...call.spec, micros: charged ? 0 : -call.spec.micros }, 0, -1, Number(failed), 0);
}

export async function settle(tx: Tx, owner: string, data: Record<string, unknown>) {
  const { id, input, output, failed } = data;
  const measured = input !== undefined || output !== undefined;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || typeof failed !== 'boolean'
    || (measured && (!amount(input) || !amount(output)))) return 400;
  const [call] = await tx<{ spec: Charge }[]>`UPDATE lobster_model_calls SET settled=true,
    measured_at=CASE WHEN ${measured && !failed} THEN clock_timestamp() END,
    actual_input=${measured ? Number(input) : null}, actual_output=${measured ? Number(output) : null}
    WHERE owner=${owner} AND id=${id} AND NOT settled AND NOT (spec ? 'media') RETURNING spec`;
  if (!call) return 204; // Duplicate receipts never change totals.
  const row = call.spec;
  const actual = measured ? Number(input) : row.input;
  const generated = measured ? Number(output) : row.output;
  const cost = row.price ? Math.ceil(actual * row.price.input + generated * row.price.output) : 0;
  await updateBill(tx, { ...row, input: actual - row.input, output: generated - row.output, micros: cost - row.micros },
    0, measured ? -1 : 0, Number(failed), 0);
  return 204;
}

export async function modelReceipt(sql: postgres.Sql, req: IncomingMessage, owner: string, start: boolean, reply: Reply) {
  if (req.method !== 'POST') return reply(405);
  try {
    const data = await input(req);
    if (!start) return reply(await sql.begin(tx => settle(tx, owner, data)));
    const result = await sql.begin(tx => reserve(tx, owner, data));
    return reply(result.status, { id: result.id, capped: result.capped });
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}

export async function resources(sql: postgres.Sql, req: IncomingMessage, owners: string[], actor: string,
  authorize: (tx: Tx) => Promise<boolean>, reply: Reply) {
  if (req.method === 'GET') {
    const today = stamp();
    const month = new URL(req.url!, 'http://localhost').searchParams.get('month') ?? today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return reply(400);
    const report = await sql.begin('isolation level repeatable read read only', async tx => {
      const [policy] = await tx<Policy[]>`SELECT revision,rules FROM lobster_policy WHERE id=1`;
      const bills = await tx<Bill[]>`SELECT day,owner,team,provider,model,input::float8,output::float8,
        micros::float8/1000000 AS usd,calls::float8,estimated::float8,failures::float8,unpriced::float8
        FROM lobster_bills WHERE day>=${month} AND day<${month + '-99'} ORDER BY day DESC,owner,provider,model`;
      const active = await tx<Resources['active']>`SELECT owner,team,provider FROM lobster_model_calls WHERE NOT settled AND expires>now()`;
      return { ...policy, bills, active, today };
    });
    return reply(200, report);
  }
  if (req.method !== 'POST') return reply(405);
  try {
    const { rules, revision } = await input(req);
    if (!Number.isSafeInteger(revision) || !validateRules(rules, owners)) return reply(400);
    const result = await sql.begin(async tx => {
      if (!await authorize(tx)) return 403;
      const rows = await tx`UPDATE lobster_policy SET rules=${tx.json(rules)},revision=revision+1
        WHERE id=1 AND revision=${Number(revision)} RETURNING revision`;
      if (!rows.length) return 409;
      await audit(tx, actor, 'modelBudget', '#' + rows[0].revision + ' · ' + rules.length);
      return 200;
    });
    return reply(result);
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}
