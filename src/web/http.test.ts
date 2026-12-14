import { createServer, get } from 'node:http';
import { type AddressInfo } from 'node:net';

import { describe, expect, test, vi } from 'vitest';

import { DshViewTickets } from './agent/ecosystem';
import { localHandler, Loopback } from './http';
import { ALL_TASKS_HEADER, TaskRoute } from './tasks/constants';
import { AGENT_HEADER, FilesRoute } from './workspaces/constants';

describe('local web access', () => {
  test('only a same-origin top-level DSH launch redirects and the ticket cannot be replayed', async () => {
    const tickets = new DshViewTickets();
    const handler = Object.assign(async () => new Response(null, { status: 404 }),
      { consumeDshView: (url: URL) => tickets.consume(url) });
    const server = createServer(localHandler('web', handler));
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, Loopback, resolve));
    try {
      const origin = 'http://' + Loopback + ':' + (server.address() as AddressInfo).port;
      const destination = 'http://127.0.0.1:2278/?token=test';
      const { path } = tickets.issue({ isReady: () => true, getAuthenticatedWebUrl: () => destination }, origin);
      const navigate = (site: string, dest: string) => new Promise<number | undefined>((resolve, reject) => {
        get(origin + path, {
          headers: { 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest },
        }, response => {
          response.resume();
          resolve(response.statusCode);
        }).on('error', reject);
      });
      expect(await navigate('cross-site', 'document')).toBe(403);
      expect(await navigate('same-origin', 'iframe')).toBe(403);
      expect(await navigate('same-origin', 'document')).toBe(303);
      expect(await navigate('same-origin', 'document')).toBe(410);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('accepts only local hostnames and same-origin application requests', async () => {
    const action = vi.fn(async (req: Request) => Response.json({ id: req.headers.get(AGENT_HEADER) }));
    const server = createServer(localHandler('web', action));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, Loopback, resolve);
    });
    try {
      const origin = 'http://' + Loopback + ':' + (server.address() as AddressInfo).port;
      const url = origin + '/api/agent/sessions';
      const headers = { 'X-Lobster-Web': '1' };
      expect((await fetch(url)).status).toBe(403);
      expect((await fetch(url, { headers: { ...headers, origin: 'https://example.org' } })).status).toBe(403);
      expect((await fetch(origin + '/api/unknown', { headers })).status).toBe(404);
      expect((await fetch(origin + '/%2e%2e%2fpackage.json')).status).toBe(404);
      expect((await fetch(url, { headers: { ...headers, origin } })).status).toBe(200);
      const files = origin + FilesRoute.List;
      expect((await fetch(files, { headers: { ...headers, [AGENT_HEADER]: '../main' } })).status).toBe(400);
      const scoped = await fetch(files, { headers: { ...headers, [AGENT_HEADER]: 'second' } });
      expect(await scoped.json()).toEqual({ id: 'second' });
      expect(scoped.headers.get('Content-Security-Policy')).toContain("frame-src 'self' blob:");
      expect(action).toHaveBeenCalledTimes(2);
      const list = origin + TaskRoute.List;
      for (const flag of ['0', '1']) {
        await fetch(list, { headers: { ...headers, [AGENT_HEADER]: 'second', [ALL_TASKS_HEADER]: flag } });
        const forwarded = action.mock.lastCall![0].headers;
        expect(forwarded.get(AGENT_HEADER)).toBe('second');
        expect(forwarded.get(ALL_TASKS_HEADER)).toBe(flag === '1' ? '1' : null);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
