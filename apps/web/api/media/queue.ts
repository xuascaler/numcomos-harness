import { createHash, randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import { activeMedia, Media as M, type MediaJob, type MediaProvider } from '../../../../src/shared/localWeb/media';
import { finishMedia, reserve } from '../budgets';
import { audit, Invalid } from '../center';
import { generate, type Outcome,type Profile, type Work } from './adapters';
import { available, type Data, identifier, type MediaOptions, Refused, type Tx } from './catalog';
import { erase, imageType, storeResult } from './storage';

type Job = Work & MediaJob & {
  owner: string; lease: string; provider: string; receipt: string; failures: number; storage: string | null;
};

export async function enqueue(tx: Tx, options: MediaOptions, owner: string, data: Data) {
  const request = identifier(data.request);
  if (typeof data.prompt !== 'string' || !data.prompt.trim() || data.prompt.length > M.MaxPrompt ||
    !Array.isArray(data.models) || !data.models.length || data.models.length > M.Batch) throw new Invalid();
  const prompt = data.prompt.trim();
  const models = data.models.map(item => ({ id: identifier(item?.id), revision: item.revision }));
  let reference: Buffer | null = null;
  if (data.reference !== undefined) {
    if (typeof data.reference !== 'string') throw new Invalid();
    const parts = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+=*)$/.exec(data.reference);
    if (!parts) throw new Invalid();
    reference = Buffer.from(parts[2], 'base64');
    if (reference.length > M.MaxSource || imageType(reference) !== parts[1]) throw new Invalid();
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([models, prompt])).update(reference ?? '').digest('hex');
  await tx`SELECT pg_advisory_xact_lock(185320620,hashtext(${owner}))`;
  const existing = await tx`SELECT id,fingerprint FROM lobster_media_jobs WHERE owner=${owner} AND request=${request} ORDER BY ordinal`;
  if (existing.length) {
    if (existing[0].fingerprint !== fingerprint) throw new Refused(409);
    return { ids: existing.map(item => item.id) };
  }
  const [{ count }] = await tx`SELECT count(*)::int FROM lobster_media_jobs WHERE owner=${owner} AND charged IS NULL`;
  if (count + models.length > 20) throw new Refused(429);
  const ids = [];
  for (const [ordinal, selection] of models.entries()) {
    const [p] = await tx<MediaProvider[]>`SELECT * FROM lobster_media_providers WHERE id=${selection.id} FOR SHARE`;
    if (!p || !available(p, owner) || !options.vault || !options.endpoints.includes(p.endpoint)) throw new Refused(403);
    if (p.revision !== selection.revision) throw new Refused(409);
    if (reference && !p.reference) throw new Invalid();
    const result = await reserve(tx, owner, { provider: p.id, model: p.model, input: 0, output: 0,
      price: { input: 0, output: 0 } }, p.micros);
    if (!result.id) throw new Refused(result.status);
    const [{ team }] = await tx`SELECT team FROM lobster_model_calls WHERE id=${result.id}`;
    const id = randomUUID();
    await tx`INSERT INTO lobster_media_jobs ${tx({ id, owner, team, provider: p.id, revision: p.revision,
      request, ordinal, fingerprint, label: p.label, model: p.model, kind: p.kind, prompt,
      reference, micros: p.micros, receipt: result.id, status: M.Queued })}`;
    ids.push(id);
  }
  await audit(tx, owner, 'media.create', request);
  return { ids };
}

async function finish(tx: Tx, job: Job, status: MediaJob['status'], charged: boolean) {
  await finishMedia(tx, job.owner, job.receipt, charged, status === M.Failed);
  await tx`UPDATE lobster_media_jobs SET status=${status},charged=${charged},lease=null,reference=null,
    progress=CASE WHEN ${status === M.Completed} THEN 100 ELSE progress END WHERE id=${job.id}`;
}

async function review(tx: Tx, id: string) {
  await tx`UPDATE lobster_media_jobs SET status=${M.Review},reference=null,lease=null WHERE id=${id}`;
}

export async function change(tx: Tx, options: MediaOptions, owner: string, data: Data, admins?: string[]) {
  const id = identifier(data.id);
  const [job] = await tx<Job[]>`SELECT * FROM lobster_media_jobs WHERE id=${id} AND NOT deleted
    AND owner IN ${tx(admins || [owner])} FOR UPDATE`;
  if (!job) throw new Refused(404);
  if (admins) {
    if (job.status !== M.Review || data.action !== M.Resolve || typeof data.charged !== 'boolean') throw new Refused(409);
    await finish(tx, job, M.Cancelled, data.charged);
  } else if (data.action === M.Remove && !activeMedia(job.status) && job.status !== M.Review && job.status !== M.Paused) {
    await erase(tx, options.bucket, id, job.storage);
  } else if (data.action === M.Cancel && (activeMedia(job.status) || job.status === M.Paused)) {
    if (data.queuedOnly && job.status !== M.Queued) throw new Refused(409);
    if (job.status === M.Queued) await finish(tx, job, M.Cancelled, false);
    else await review(tx, id);
  } else if (data.action === M.Resume && job.status === M.Paused && job.remote) {
    await tx`UPDATE lobster_media_jobs SET status=${M.Running},due=now(),failures=0 WHERE id=${id}`;
  } else throw new Refused(409);
  await audit(tx, owner, 'media.' + data.action + (admins ? (data.charged ? '.charge' : '.release') : ''), id);
  return { id };
}

// Only the lease holder may persist a result. An interrupted POST is never automatically repeated.
async function claim(tx: Tx, options: MediaOptions, owners: string[]) {
  const [job] = await tx<Job[]>`SELECT * FROM lobster_media_jobs WHERE status IN (${M.Queued},${M.Running},${M.Sending})
    AND due<=now() AND owner IN ${tx(owners)} ORDER BY due,created,ordinal LIMIT 1 FOR UPDATE SKIP LOCKED`;
  if (!job) return;
  if (job.status === M.Sending) return review(tx, job.id);
  const [p] = await tx<Profile[]>`SELECT * FROM lobster_media_providers WHERE id=${job.provider} FOR SHARE`;
  const [account] = await tx`SELECT enabled FROM lobster_accounts WHERE owner=${job.owner}`;
  if (!account?.enabled || !p.enabled || !options.vault || !options.endpoints.includes(p.endpoint)) {
    if (!job.remote) return finish(tx, job, M.Cancelled, false);
    await tx`UPDATE lobster_media_jobs SET status=${M.Paused},lease=null WHERE id=${job.id}`;
    return;
  }
  const lease = randomUUID();
  await tx`UPDATE lobster_media_jobs SET lease=${lease},due=now()+interval '180 seconds',
    status=${job.remote ? M.Running : M.Sending} WHERE id=${job.id}`;
  return { job, p, lease };
}

export async function tick(sql: postgres.Sql, options: MediaOptions, owners: string[]) {
  const work = await sql.begin(tx => claim(tx, options, owners));
  if (!work) return;
  const { job, p, lease } = work;
  const current = async (tx: Tx) => (await tx`SELECT 1 FROM lobster_media_jobs WHERE id=${job.id} AND lease=${lease} FOR UPDATE`).length;
  let result: Outcome | undefined;
  try {
    result = await generate(options, p, job, AbortSignal.timeout(110000));
    const outcome = result;
    await sql.begin(async tx => {
      if (!(await current(tx))) return;
      if ('rejected' in outcome) return finish(tx, job, M.Failed, false);
      if ('remote' in outcome) {
        await tx`UPDATE lobster_media_jobs SET status=${M.Running},remote=${outcome.remote},reference=null,
          progress=greatest(progress,${outcome.progress}),lease=null,due=now()+interval '5 seconds',failures=0 WHERE id=${job.id}`;
        return;
      }
      const asset = await storeResult(tx, options.bucket, job.id, job.kind, outcome.asset);
      await tx`UPDATE lobster_media_jobs SET ${tx(asset)} WHERE id=${job.id}`;
      await finish(tx, job, M.Completed, true);
    });
  } catch {
    await sql.begin(async tx => {
      if (!(await current(tx))) return;
      if (!job.remote) return review(tx, job.id);
      const failures = job.failures + 1;
      await tx`UPDATE lobster_media_jobs SET status=${failures >= 5 ? M.Paused : M.Running},lease=null,failures=${failures},
        due=now()+${Math.min(120, 5 * 2 ** failures)} * interval '1 second' WHERE id=${job.id}`;
    });
  } finally {
    if (result && 'asset' in result && !result.asset.bodyUsed) await result.asset.body?.cancel();
  }
}
