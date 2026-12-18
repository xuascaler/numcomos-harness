import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { ManagedWeb } from '../../../../src/shared/localWeb/managed';
import { Media as M, MediaProtocol as P, mediaUrl } from '../../../../src/shared/localWeb/media';
import { Scope } from '../../contract';
import { platform } from '../platform';
import { sessionCookie } from '../sso';
import { hash } from '../tenants';
import { configure, type MediaOptions } from './catalog';
import { change, enqueue } from './queue';

test.skipIf(!process.env.TEST_DATABASE_URL)('serializes media submissions, recovers leases and settles once', async () => {
  const admin = postgres(process.env.TEST_DATABASE_URL!, { onnotice() {} });
  const schema = 'media_' + randomBytes(8).toString('hex');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.searchParams.set('search_path', schema);
  const sql = postgres(url.href, { onnotice() {} });
  const endpoint = 'https://studio.example/v1';
  const options: MediaOptions = { endpoints: [endpoint], downloads: [], vault: randomBytes(32) };
  const users = ['alice','bob'].map(id => ({ id, loginHash: hash(randomUUID()), workerToken: randomBytes(25).toString('hex') }));
  const placeholder = createServer().listen(0,'127.0.0.1');
  await once(placeholder,'listening');
  const port = (placeholder.address() as AddressInfo).port;
  placeholder.close();
  const base = 'http://127.0.0.1:' + port;
  const app = await platform({ database: url.href, users, admins: ['bob'], managedOrigin: base,
    media: options, idleMs: 60000 });
  const owner = users[0].id;
  const realFetch = globalThis.fetch;
  try {
    app.server.listen(port,'127.0.0.1');
    await once(app.server, 'listening');
    const api = (token: string, body?: object) => realFetch(base + M.Internal, {
      headers: { authorization: 'Bearer ' + token, [ManagedWeb.Owner]: owner },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    });
    expect((await api(users[1].workerToken)).status).toBe(401);
    const browser = async (account: string) => {
      const key = randomUUID();
      await sql`INSERT INTO lobster_sessions(digest,owner,expires) VALUES(${hash(key)},${account},now()+interval '1 hour')`;
      const cookie = sessionCookie(key).split(';')[0];
      return (path: string, body?: object, range?: string) => realFetch(base + path, {
        headers: { cookie, origin: base, 'x-lobster': '1', [ManagedWeb.Account]: account,
          ...(range && { range }) }, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      });
    };
    const alice = await browser(owner);
    const bob = await browser('bob');
    expect((await alice(M.Admin)).status).toBe(403);
    const model = { action: M.Save, model: 'gpt-image-1', label: 'Studio', protocol: P.Images, endpoint,
      key: 'dummy-secret', micros: 20000, reference: true, rollout: 100 };
    const published = await bob(M.Admin, model);
    expect(published.status).toBe(200);
    const { id } = await published.json();
    expect(await (await bob(M.Admin)).text()).not.toContain('dummy-secret');
    expect((await bob(M.Admin, { ...model, id, revision: 0 })).status).toBe(409);
    const catalog = await (await api(users[0].workerToken)).json();
    expect(catalog.models[0]).toMatchObject({ id, micros: 20000 });
    expect(JSON.stringify(catalog)).not.toContain('dummy-secret');
    const item = { id, revision: 1 };
    const data = { action: M.Create, prompt: 'test', request: randomUUID(), models: [item] };
    const create = (body: object) => sql.begin(tx => enqueue(tx, options, owner, { ...data, ...body }));
    const rules = [{ scope: Scope.user, name: owner, dayUsd: 0.03 }];
    await sql`UPDATE lobster_policy SET rules=${sql.json(rules)} WHERE id=1`;
    await expect(create({ models: [item,item] })).rejects.toMatchObject({ status: 402 });
    expect(await sql`SELECT id FROM lobster_model_calls`).toHaveLength(0);
    const [one,two] = await Promise.all([create({}),create({})]);
    expect(one).toEqual(two);
    await expect(create({ prompt: 'different' })).rejects.toMatchObject({ status: 409 });
    const job = one.ids[0];
    await expect(sql.begin(tx => change(tx,options,'bob',{ action: M.Cancel, id: job }))).rejects.toMatchObject({ status: 404 });
    await sql.begin(tx => change(tx,options,owner,{ action: M.Cancel, id: job }));
    const sent = await api(users[0].workerToken, { ...data, request: randomUUID() });
    expect(sent.status).toBe(200);
    const { ids } = await sent.json();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFZkAAAAASUVORK5CYII=';
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ b64_json: png }] }));
    vi.stubGlobal('fetch', mock);
    await Promise.all([app.mediaTick(),app.mediaTick()]);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(await sql`SELECT status,charged,mime FROM lobster_media_jobs WHERE id=${ids[0]}`).toMatchObject([
      { status: M.Completed, charged: true, mime: 'image/png' }]);
    expect(await sql`SELECT * FROM lobster_media_chunks`).toHaveLength(1);
    const path = mediaUrl(owner,ids[0]);
    const part = await alice(path, undefined, 'bytes=1-4');
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(Buffer.from(png,'base64').subarray(1,5));
    expect((await alice(path,undefined,'bytes=999999-')).status).toBe(416);
    expect((await bob(path)).status).toBe(403);
    expect((await bob(mediaUrl('bob',ids[0]))).status).toBe(404);
    await sql.begin(tx => change(tx,options,owner,{ action: M.Remove, id: ids[0] }));
    expect((await alice(path)).status).toBe(404);
    expect(await sql`SELECT * FROM lobster_media_chunks`).toHaveLength(0);
    await sql`UPDATE lobster_policy SET rules='[]' WHERE id=1`;
    const stale = (await create({ request: randomUUID() })).ids[0];
    await sql`UPDATE lobster_media_jobs SET status=${M.Sending} WHERE id=${stale}`;
    await app.mediaTick();
    expect(mock).toHaveBeenCalledTimes(1);
    const resolve = () => sql.begin(tx => change(tx,options,'bob',{ id: stale, action: M.Resolve, charged: false },[owner]));
    await resolve();
    await expect(resolve()).rejects.toMatchObject({ status: 409 });
    expect(await sql`SELECT id FROM lobster_model_calls WHERE NOT settled`).toHaveLength(0);
    const [{ total }] = await sql`SELECT sum(micros)::int AS total FROM lobster_bills`;
    expect(total).toBe(20000);
    const video = await sql.begin(tx => configure(tx, options, 'bob', {
      ...model, protocol: P.Video, model: 'clip', seconds: 4,
    }));
    const response = await alice(M.Api, { ...data, request: randomUUID(), models: [{ id: video.id, revision: 1 }] });
    const [clip] = (await response.json()).ids;
    mock.mockResolvedValueOnce(Response.json({ id: 'clip-1', status: 'queued' }));
    await app.mediaTick();
    expect(await sql`SELECT remote,status FROM lobster_media_jobs WHERE id=${clip}`).toMatchObject([
      { remote: 'clip-1', status: M.Running }]);
    await sql`UPDATE lobster_media_jobs SET due=now(), failures=4 WHERE id=${clip}`;
    mock.mockRejectedValueOnce(new Error('timeout'));
    await app.mediaTick();
    expect((await alice(M.Api,{ action: M.Resume, id: clip })).status).toBe(200);
    mock.mockResolvedValueOnce(Response.json({ id: 'clip-1', status: 'completed' }))
      .mockResolvedValueOnce(new Response(Buffer.concat([Buffer.from('0000ftyp'),Buffer.alloc(600000)])));
    await app.mediaTick();
    expect(mock.mock.calls.filter(([,init]) => init.method === 'POST')).toHaveLength(2);
    const videoPart = await alice(mediaUrl(owner,clip), undefined, 'bytes=524285-524291');
    expect(videoPart.status).toBe(206);
    expect((await videoPart.arrayBuffer()).byteLength).toBe(7);
  } finally {
    vi.unstubAllGlobals();
    app.server.close();
    await app.close();
    await sql.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    await admin.end();
  }
}, 30000);
