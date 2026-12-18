import type { IncomingMessage, ServerResponse } from 'node:http';

import type postgres from 'postgres';

import { Media as M } from '../../../../src/shared/localWeb/media';
import { input, Invalid } from '../center';
import { catalog, configure, identifier, type MediaOptions, overview, Refused, type Tx } from './catalog';
import { change, enqueue } from './queue';
import { asset } from './storage';

export async function mediaRequest(sql: postgres.Sql, options: MediaOptions, owners: string[], owner: string,
  req: IncomingMessage, res: ServerResponse, verify: (tx: Tx) => Promise<unknown>,
  reply: (status: number, value?: object) => void) {
  try {
    const url = new URL(req.url!, 'http://localhost');
    const admin = url.pathname === M.Admin;
    if (req.method !== 'GET' && req.method !== 'POST') return reply(405);
    if (url.pathname === M.Asset && (req.method !== 'GET' || url.searchParams.get('owner') !== owner)) return reply(403);
    const data = req.method === 'POST' ? await input(req, admin ? 65536 : 9 * 1024 * 1024) : undefined;
    const result = await sql.begin(async tx => {
      if (!await verify(tx)) throw new Refused(403);
      if (admin) {
        if (!data) return overview(tx, options, owners);
        return data.action === M.Resolve ? change(tx, options, owner, data, owners) : configure(tx, options, owner, data);
      }
      if (url.pathname === M.Asset) {
        return asset(tx, options.bucket, owner, identifier(url.searchParams.get('id')), req, res, url.searchParams.has('download'));
      }
      if (data) return data.action === M.Create ? enqueue(tx, options, owner, data) : change(tx, options, owner, data);
      const id = url.searchParams.get('id');
      const page = Number(url.searchParams.get('page'));
      if (!Number.isInteger(page) || page < 0 || page > 1000000) throw new Invalid();
      const jobs = await tx`SELECT id,prompt,kind,label,model,status,progress,created,micros,mime,bytes,charged
        FROM lobster_media_jobs WHERE owner=${owner} AND NOT deleted ${id ? tx`AND id=${identifier(id)}` : tx``}
        ORDER BY created DESC,id DESC LIMIT 25 OFFSET ${page * 24}`;
      return { jobs: jobs.slice(0, 24), more: jobs.length > 24, models: await catalog(tx, options, owner) };
    });
    if (!res.headersSent) reply(200, result || {});
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (error instanceof Refused) return reply(error.status);
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    if ((error as { code?: string })?.code === '23505') return reply(409);
    throw error;
  }
}
