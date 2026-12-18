import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { AwsClient } from 'aws4fetch';

import { readImageDimensions,sniffImageMimeType } from '../../../../src/shared/cowork/imageAttachments';
import { Media as M } from '../../../../src/shared/localWeb/media';
import { Refused, type Tx } from './catalog';

const chunkSize = 512 * 1024;
const database = 'postgres';
const formats = new Set(['image/png', 'image/jpeg', 'image/webp']);
export function imageType(data: Buffer) {
  const type = sniffImageMimeType(data);
  const size = readImageDimensions(data);
  if (!type || !formats.has(type) || !size?.width || !size.height || size.width * size.height > 64000000) {
    throw new Refused(400);
  }
  return type;
}

export function bucketSettings(env: NodeJS.ProcessEnv) {
  const { MEDIA_S3_URL: base, MEDIA_S3_ACCESS_KEY: accessKeyId, MEDIA_S3_SECRET_KEY: secretAccessKey } = env;
  if (!base && !accessKeyId && !secretAccessKey) return;
  if (!base || !accessKeyId || !secretAccessKey ||
    !/^https?:\/\/[\w.:-]+\/[\w.-]+(?:\/[\w.-]+)*$/.test(base)) throw new Error('Invalid media bucket settings');
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: env.MEDIA_S3_REGION || 'us-east-1', retries: 0 });
  return async (id: string, method: string, headers: Record<string,string>, body?: AsyncIterable<Buffer>) => {
    const signed = await client.sign(base + '/' + id, { method, headers });
    const result = await fetch(signed.url, { headers: signed.headers, method, redirect: 'error',
      signal: AbortSignal.timeout(90000), ...(body && { body: Readable.toWeb(Readable.from(body)), duplex: 'half' }) } as RequestInit);
    if (!result.ok) {
      await result.body?.cancel();
      throw new Refused(502);
    }
    return result;
  };
}
export type Bucket = NonNullable<ReturnType<typeof bucketSettings>>;

async function* parts(tx: Tx, id: string, start: number, end: number) {
  for (let part = Math.floor(start / chunkSize); part <= Math.floor(end / chunkSize); part++) {
    const [row] = await tx`SELECT data FROM lobster_media_chunks WHERE job=${id} AND part=${part}`;
    const offset = part * chunkSize;
    yield (row.data as Buffer).subarray(Math.max(0, start - offset), end - offset + 1);
  }
}

export async function storeResult(tx: Tx, bucket: Bucket | undefined, id: string, kind: string, response: Response) {
  const max = (kind === M.Image ? 12 : 200) * 1024 * 1024;
  if (!response.body || Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel();
    throw new Error('Invalid asset length');
  }
  let bytes = 0, part = 0, used = 0, mime = '';
  const buffer = Buffer.alloc(chunkSize);
  async function flush() {
    const data = buffer.subarray(0, used);
    if (!part) {
      if (kind === M.Image) mime = imageType(data);
      else if (data.toString('ascii', 4, 8) === 'ftyp') mime = 'video/mp4';
      else if (data.toString('hex', 0, 4) === '1a45dfa3') mime = 'video/webm';
      else throw new Error('Unknown asset type');
    }
    await tx`INSERT INTO lobster_media_chunks(job,part,data) VALUES (${id},${part++},${data})`;
    used = 0;
  }
  for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
    if ((bytes += chunk.length) > max) throw new Error('Asset too large');
    for (let offset = 0; offset < chunk.length;) {
      const count = chunk.copy(buffer, used, offset);
      used += count;
      offset += count;
      if (used === chunkSize) await flush();
    }
  }
  if (used) await flush();
  if (!bytes) throw new Error('Empty asset');
  if (bucket) {
    const result = await bucket(id, 'PUT', { 'content-type': mime, 'content-length': String(bytes),
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }, parts(tx, id, 0, bytes - 1));
    await result.body?.cancel();
    await tx`DELETE FROM lobster_media_chunks WHERE job=${id}`;
  }
  return { bytes, mime, storage: bucket ? 's3' : database };
}

export async function erase(tx: Tx, bucket: Bucket | undefined, id: string, storage: string | null) {
  if (storage === database) await tx`DELETE FROM lobster_media_chunks WHERE job=${id}`;
  else if (storage) {
    if (!bucket) throw new Refused(503);
    await (await bucket(id, 'DELETE', {})).body?.cancel();
  }
  await tx`UPDATE lobster_media_jobs SET prompt='',storage=null,deleted=true WHERE id=${id}`;
}

export async function asset(tx: Tx, bucket: Bucket | undefined, owner: string, id: string,
  req: IncomingMessage, res: ServerResponse, download: boolean) {
  const [job] = await tx`SELECT mime,bytes,storage FROM lobster_media_jobs WHERE owner=${owner}
    AND id=${id} AND status=${M.Completed} AND NOT deleted FOR SHARE`;
  if (!job) throw new Refused(404);
  const { bytes, mime, storage } = job;
  const range = req.headers.range;
  let start = 0, end = bytes - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || !(match[1] || match[2])) throw new Refused(416);
    start = match[1] ? Number(match[1]) : Math.max(0, bytes - Number(match[2]));
    if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    if (start > end) {
      res.setHeader('Content-Range', 'bytes */' + bytes);
      throw new Refused(416);
    }
  }
  const span = 'bytes=' + start + '-' + end;
  let stream: Readable;
  if (storage === database) stream = Readable.from(parts(tx, id, start, end));
  else {
    if (!bucket) throw new Refused(503);
    const source = await bucket(id, 'GET', range ? { range: span } : {});
    if (!source.body || (range && source.status !== 206)) {
      await source.body?.cancel();
      throw new Refused(502);
    }
    stream = Readable.fromWeb(source.body as Parameters<typeof Readable.fromWeb>[0]);
  }
  res.writeHead(range ? 206 : 200, { 'Content-Type': mime, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...(range && { 'Content-Range': 'bytes ' + span.slice(6) + '/' + bytes }),
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="' + id + '.' + mime.split('/')[1] + '"',
    'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  await pipeline(stream, res);
}
