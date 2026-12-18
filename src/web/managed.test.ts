import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { DshView } from '../shared/localWeb/constants';
import { ManagedWeb as M, publicOrigin } from '../shared/localWeb/managed';
import { DshViewTickets } from './agent/ecosystem';
import { localHandler, Loopback } from './http';
import { managedWorker, prepareVolume } from './managed';

const origin = 'https://work.example.test';
const env = {
  LOBSTER_WEB_MANAGED: '1', WEB_TOKEN: 'a'.repeat(32), PUBLIC_ORIGIN: origin,
  RUNTIME_OWNER: 'alice', LOBSTER_WEB_DISK: '/data/workspace', LOBSTER_WEB_HOME: '/data/local-web',
};
const status = () => ({ due: 123, busy: false });

describe('managed local web', () => {
  test('prevents accidental reuse of scratch, enterprise and other accounts’ volumes', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'managed-volume-')));
    const prepare = (id: string) => prepareVolume(root, id, join(root, 'local-web'), join(root, 'workspace'));
    try {
      if (process.platform === 'linux' && root.startsWith('/tmp/')) {
        expect(() => prepare('alice')).toThrow('Temporary runtime volume');
        return;
      }
      prepare('alice');
      prepare('alice');
      expect(() => prepare('bob')).toThrow('Incorrect workspace owner');
      writeFileSync(join(root, 'web.sqlite'), '');
      expect(() => prepare('alice')).toThrow('separate data volume');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('keeps the loopback default and rejects incomplete or untrusted configuration', () => {
    expect(managedWorker({}, status)).toBeUndefined();
    expect(() => managedWorker({ ...env, WEB_TOKEN: '' }, status)).toThrow();
    expect(() => managedWorker({ ...env, RUNTIME_OWNER: '../' }, status)).toThrow();
    for (const value of ['http://work.example.test', origin + '/', origin + '/abc', 'https://me@work.example.test']) {
      expect(() => publicOrigin(value)).toThrow();
    }
  });

  test('only the right worker credential, generation, session and external origin reach business routes', () => {
    const worker = managedWorker(env, status)!;
    const valid = {
      host: new URL(origin).host, origin, authorization: 'Bearer ' + env.WEB_TOKEN,
      [M.Owner]: env.RUNTIME_OWNER, [M.Generation]: worker.generation, [M.Binding]: 'b'.repeat(64),
    };
    const verify = (headers: Record<string, string>) =>
      worker.authorize({ headers: { ...valid, ...headers }, method: 'GET', url: DshView.Page });
    expect(verify({})).toBe(200);
    expect(verify({ authorization: '' })).toBe(401);
    expect(verify({ [M.Owner]: 'bob' })).toBe(401);
    expect(verify({ [M.Generation]: managedWorker(env, status)!.generation })).toBe(409);
    expect(verify({ [M.Binding]: '' })).toBe(403);
    expect(verify({ origin: 'https://elsewhere.example.test' })).toBe(403);
    expect(verify({ host: Loopback })).toBe(403);
  });

  test('exposes health but protects runtime state and checks generation on scheduler polls', async () => {
    const worker = managedWorker(env, status)!;
    const server = createServer(localHandler('web', async () => new Response(null), worker));
    server.listen(0, Loopback);
    await once(server, 'listening');
    const base = 'http://' + Loopback + ':' + (server.address() as AddressInfo).port;
    try {
      const headers = { authorization: 'Bearer ' + env.WEB_TOKEN, [M.Owner]: env.RUNTIME_OWNER };
      for (const path of [M.Live, M.Ready]) expect((await fetch(base + path)).status).toBe(200);
      for (const path of ['/', M.Runtime, M.Dsh]) expect((await fetch(base + path)).status).toBe(401);
      expect(await (await fetch(base + M.Runtime, { headers })).json()).toEqual({
        ...status(), owner: env.RUNTIME_OWNER, generation: worker.generation,
      });
      expect((await fetch(base + M.Runtime, { method: 'POST', headers })).status).toBe(409);
      expect((await fetch(base + M.Runtime, { method: 'POST', headers: { ...headers, [M.Generation]: worker.generation } })).status).toBe(200);
    } finally {
      server.close();
    }
  });

  test('a DSH launch cannot move to another login or survive worker replacement', () => {
    const tickets = new DshViewTickets();
    const target = 'http://127.0.0.1:41122/?token=private';
    const { path } = tickets.issue({ isReady: () => true, getAuthenticatedWebUrl: () => target }, origin, 'session');
    const url = new URL(path, origin);
    expect(tickets.consume(url)).toBeUndefined();
    expect(tickets.consume(url, 'other')).toBeUndefined();
    expect(new DshViewTickets().consume(url, 'session')).toBeUndefined();
    expect(tickets.consume(url, 'session')).toBe(target);
    expect(tickets.consume(url, 'session')).toBeUndefined();
  });
});
