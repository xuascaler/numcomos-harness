import { createHash, randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import { Media as M, mediaKind, type MediaModel, MediaProtocol as P, type MediaProvider } from '../../../../src/shared/localWeb/media';
import { audit, Invalid } from '../center';
import { seal, vaultKey } from '../providers';
import type { Bucket } from './storage';

export type Tx = postgres.TransactionSql;
export type MediaOptions = { vault?: Buffer; endpoints: string[]; downloads: string[]; bucket?: Bucket };
export type Data = Record<string, unknown>;
export class Refused extends Error {
  constructor(readonly status: number) { super('Media request refused'); }
}

export function mediaSettings(env: NodeJS.ProcessEnv): MediaOptions {
  const parse = (s?: string) => [...new Set(s?.split(',').map(str => str.trim().replace(/\/+$/, '')).filter(Boolean))];
  const endpoints = parse(env.MEDIA_PROVIDER_BASES);
  const downloads = parse(env.MEDIA_DOWNLOAD_ORIGINS);
  for (const value of [...endpoints, ...downloads]) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin + url.pathname.replace(/\/+$/, '') !== value ||
      (downloads.includes(value) && value !== url.origin)) throw new Error('Invalid media endpoint');
  }
  return { vault: vaultKey(env.PROVIDER_VAULT_KEY), endpoints, downloads };
}

export async function provisionMedia(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_media_providers (
    id uuid PRIMARY KEY, revision int NOT NULL, label text NOT NULL, endpoint text NOT NULL,
    protocol text NOT NULL, kind text NOT NULL, model text NOT NULL, seconds int NOT NULL,
    reference boolean NOT NULL, micros int NOT NULL, enabled boolean NOT NULL, rollout int NOT NULL,
    ciphertext text NOT NULL, UNIQUE(label,model))`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_media_jobs (
    id uuid PRIMARY KEY, owner text NOT NULL REFERENCES lobster_accounts ON DELETE CASCADE,
    team text NOT NULL, provider uuid NOT NULL REFERENCES lobster_media_providers, revision int NOT NULL,
    request uuid NOT NULL, ordinal int NOT NULL, fingerprint text NOT NULL, UNIQUE(owner,request,ordinal),
    label text NOT NULL, model text NOT NULL, kind text NOT NULL, prompt text NOT NULL,
    reference bytea, micros int NOT NULL, charged boolean, receipt uuid NOT NULL UNIQUE,
    created timestamptz NOT NULL DEFAULT now(), status text NOT NULL, progress int NOT NULL DEFAULT 0,
    remote text, lease uuid, due timestamptz NOT NULL DEFAULT now(), failures int NOT NULL DEFAULT 0,
    reason text, mime text, bytes int, storage text, deleted boolean NOT NULL DEFAULT false)`;
  await tx`CREATE INDEX IF NOT EXISTS media_due ON lobster_media_jobs(status,due)`;
  await tx`CREATE INDEX IF NOT EXISTS media_owner ON lobster_media_jobs(owner,created DESC,id DESC)`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_media_chunks (
    job uuid NOT NULL REFERENCES lobster_media_jobs ON DELETE CASCADE, part int NOT NULL,
    data bytea NOT NULL, PRIMARY KEY(job,part))`;
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value)) throw new Invalid();
  return value;
}

export function available(row: Pick<MediaProvider, 'id' | 'rollout' | 'enabled'>, owner: string) {
  return row.enabled && createHash('sha256').update(row.id + '/' + owner).digest().readUInt32BE() % 100 < row.rollout;
}

export async function catalog(tx: Tx, options: MediaOptions, owner: string): Promise<MediaModel[]> {
  if (!options.vault || !options.endpoints.length) return [];
  const rows = await tx<MediaProvider[]>`SELECT id,revision,label,model,protocol,kind,seconds,reference,micros,enabled,rollout
    FROM lobster_media_providers WHERE enabled AND endpoint IN ${tx(options.endpoints)} ORDER BY label,model`;
  return rows.filter(row => available(row, owner)).map(({ enabled: _enabled, rollout: _rollout, ...info }) => info);
}

export async function overview(tx: Tx, options: MediaOptions, owners: string[]) {
  const providers = await tx`SELECT id,revision,label,model,endpoint,protocol,kind,seconds,reference,micros,enabled,rollout
    FROM lobster_media_providers ORDER BY label,model`;
  const reviews = await tx`SELECT id,owner,model,micros,created FROM lobster_media_jobs
    WHERE status=${M.Review} AND owner IN ${tx(owners)} ORDER BY created LIMIT 100`;
  const totals = await tx`SELECT owner,team,kind,count(*)::int AS count,
    count(*) FILTER(WHERE status=${M.Completed})::int AS completed,
    coalesce(sum(micros) FILTER(WHERE charged IS NOT FALSE),0)::float8 AS micros
    FROM lobster_media_jobs WHERE created>=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      AND owner IN ${tx(owners)} GROUP BY owner,team,kind ORDER BY owner,team,kind`;
  return { providers, reviews, totals, endpoints: options.endpoints, configured: !!options.vault && options.endpoints.length > 0 };
}

export async function configure(tx: Tx, options: MediaOptions, actor: string, data: Data) {
  const id = data.id ? identifier(data.id) : randomUUID();
  const [old] = await tx<(MediaProvider & { ciphertext: string })[]>`SELECT * FROM lobster_media_providers WHERE id=${id} FOR UPDATE`;
  if (data.id && (!old || old.revision !== data.revision)) throw new Refused(409);
  if (old && (data.action === M.Enable || data.action === M.Disable)) {
    await tx`UPDATE lobster_media_providers SET enabled=${data.action === M.Enable},revision=revision+1 WHERE id=${id}`;
  } else {
    const { label, endpoint, key, model, micros, reference, rollout } = data;
    const protocol = data.protocol as P;
    if (!options.vault || typeof endpoint !== 'string' || !options.endpoints.includes(endpoint)) throw new Refused(403);
    if (data.action !== M.Save || !Object.values(P).includes(protocol) ||
      typeof label !== 'string' || !label.trim() || label.length > 64 ||
      typeof model !== 'string' || !/^[\w./:-]{1,128}$/.test(model) ||
      typeof reference !== 'boolean' || typeof micros !== 'number' || !Number.isInteger(micros) || micros < 0 || micros > 1e9 ||
      typeof rollout !== 'number' || !Number.isInteger(rollout) || rollout < 0 || rollout > 100) throw new Invalid();
    const kind = mediaKind(protocol);
    const seconds = kind === M.Video ? data.seconds : 0;
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) ||
      (kind === M.Video && (seconds < 2 || seconds > 30))) throw new Invalid();
    if (old && (await tx`SELECT 1 FROM lobster_media_jobs WHERE provider=${id} AND charged IS NULL LIMIT 1`).length) {
      throw new Refused(409);
    }
    const ciphertext = !key && old?.endpoint === endpoint ? old.ciphertext :
      typeof key === 'string' && /^[!-~]{1,4096}$/.test(key) ? seal(options.vault, id, endpoint, key) : null;
    if (!ciphertext) throw new Invalid();
    const row = { label: label.trim(), endpoint, model, micros, reference, revision: (old?.revision ?? 0) + 1,
      protocol, kind, seconds, rollout, ciphertext };
    if (old) await tx`UPDATE lobster_media_providers SET ${tx(row)} WHERE id=${id}`;
    else await tx`INSERT INTO lobster_media_providers ${tx({ ...row, id, enabled: true })}`;
  }
  await audit(tx, actor, 'media.' + data.action, id);
  return { id };
}
