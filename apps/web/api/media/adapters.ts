import { Readable } from 'node:stream';

import { Media as M, MediaProtocol as P, type MediaProvider } from '../../../../src/shared/localWeb/media';
import { unlock } from '../providers';
import type { MediaOptions } from './catalog';
import { imageType } from './storage';
import { compileVideoDownload, compileVideoQuery, compileVideoRequest, parseVideoResponse } from './video-protocol.mjs';

export type Work = { id: string; prompt: string; remote: string | null; reference: Buffer | null };
export type Profile = MediaProvider & { ciphertext: string };
export type Outcome = { asset: Response } | { remote: string; progress: number } | { rejected: true };

async function json(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Provider unavailable');
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
    if ((bytes += chunk.length) > 18 * 1024 * 1024) throw new Error('Provider response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function multipart(p: Profile, work: Work, video: boolean) {
  const form = new FormData();
  form.append('model', p.model);
  form.append('prompt', work.prompt);
  if (video) form.append('seconds', String(p.seconds));
  if (work.reference) {
    const type = imageType(work.reference);
    form.append(video ? 'input_reference' : 'image', new Blob([new Uint8Array(work.reference)], { type }),
      'reference.' + type.split('/')[1]);
  }
  return form;
}

// Adapters only translate wire formats. Routing, secrets, billing and persistence stay in the host.
export async function generate(options: MediaOptions, p: Profile, work: Work, signal: AbortSignal): Promise<Outcome> {
  const authorization = 'Bearer ' + unlock(options.vault!, p);
  const origin = new URL(p.endpoint).origin;
  const request = (url: string, body?: FormData | object, headers?: Record<string, string>) => {
    if (!url.startsWith(p.endpoint + '/') || new URL(url).origin !== origin) throw new Error('Invalid provider path');
    const form = body instanceof FormData;
    return fetch(url, { signal, redirect: 'error', method: body ? 'POST' : 'GET',
      headers: { ...headers, authorization, ...(body && { 'Idempotency-Key': work.id }),
        ...(body && !form && { 'content-type': 'application/json' }) },
      body: form ? body : body && JSON.stringify(body) });
  };
  async function download(raw: string) {
    const url = new URL(raw);
    if (url.username || url.password || url.protocol !== 'https:' ||
      (origin !== url.origin && !options.downloads.includes(url.origin))) throw new Error('Asset origin not allowed');
    // A returned URL is never trusted with a provider credential, even on the same host.
    const asset = await fetch(url, { signal, redirect: 'error' });
    if (asset.ok) return { asset };
    await asset.body?.cancel();
    throw new Error('Asset unavailable');
  }
  const { model, endpoint } = p;
  const { remote, prompt, reference } = work;
  const active = { model, baseUrl: endpoint, apiKeyEnv: 'MEDIA_KEY',
    protocol: p.protocol === P.Sora ? P.Video : p.protocol, parameters: { duration: p.seconds } };
  let response: Response;
  if (p.kind === M.Image) {
    response = reference ? await request(endpoint + '/images/edits', multipart(p, work, false)) :
      await request(endpoint + '/images/generations', { prompt, model, n: 1,
        ...(!model.startsWith('gpt-image') && { response_format: 'b64_json' }) });
  } else if (remote) {
    response = await request(compileVideoQuery(active, remote).url);
  } else if (p.protocol === P.Sora) {
    response = await request(endpoint + '/videos', multipart(p, work, true));
  } else {
    const spec = compileVideoRequest(active, { prompt, operation: reference ? 'i2v' : 't2v',
      ...(reference && { sourceUrl: 'data:' + imageType(reference) + ';base64,' + reference.toString('base64') }) });
    response = await request(spec.url, spec.body, spec.headers);
  }
  if (!remote && [400,401,403,404,413,415,422,429].includes(response.status)) {
    await response.body?.cancel();
    return { rejected: true };
  }
  const data = await json(response);
  if (p.kind === M.Image) {
    const item = data?.data?.[0];
    if (typeof item?.b64_json === 'string') return { asset: new Response(Buffer.from(item.b64_json, 'base64')) };
    return download(item?.url);
  }
  const parsed = parseVideoResponse(active, data);
  if (parsed.status === M.Failed || parsed.status === M.Cancelled) return { rejected: true };
  const task = remote || parsed.taskId;
  if (task && !/^[a-zA-Z0-9_-][\w.:-]{0,255}$/.test(task)) throw new Error('Invalid task id');
  if (parsed.status === M.Completed && (remote || !task)) {
    if (parsed.url) return download(parsed.url);
    const spec = task && compileVideoDownload(active, task);
    if (!spec) throw new Error('Missing video');
    const asset = await request(spec.url);
    if (asset.ok) return { asset };
    await asset.body?.cancel();
    throw new Error('Missing content');
  }
  if (!task || (remote && !['queued', 'in_progress', M.Running].includes(parsed.status))) throw new Error('Invalid provider state');
  return { remote: task, progress: Math.min(99, Math.floor(parsed.progress || 0)) };
}
