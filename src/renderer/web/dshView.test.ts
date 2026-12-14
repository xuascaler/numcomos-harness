import { DshView } from '@shared/localWeb/constants';
import { afterEach, expect, test, vi } from 'vitest';

import { AgentError } from '../../web/agent/constants';
import { AGENT_HEADER } from '../../web/workspaces/constants';
import { bindAgent } from './api';
import { openEcosystemView, requestDshView, takeLaunchAgent } from './dshView';

afterEach(() => {
  bindAgent(() => 'main');
  vi.unstubAllGlobals();
});

test('opens a fresh tab synchronously and severs the opener before handing off the selected agent once', async () => {
  const data = new Map<string, string>();
  const sessionStorage = {
    setItem: (key: string, value: string) => data.set(key, value),
    getItem: (key: string) => data.get(key) ?? null,
    removeItem: (key: string) => data.delete(key),
  };
  const opener = {};
  const replace = vi.fn();
  const tab = { opener, sessionStorage, location: { replace } };
  const open = vi.fn(() => tab);
  vi.stubGlobal('window', { open });
  bindAgent(() => 'analyst');
  expect(takeLaunchAgent(sessionStorage)).toBeUndefined();
  const started = openEcosystemView();
  expect(open).toHaveBeenCalledWith('about:blank', '_blank');
  expect(tab.opener).toBeNull();
  expect(replace).toHaveBeenCalledWith(DshView.Page);
  expect(await started).toEqual({ ok: true });
  expect(takeLaunchAgent(sessionStorage)).toBe('analyst');
  expect(takeLaunchAgent(sessionStorage)).toBeUndefined();
});

test('a blocked tab does not start a host or expose the runtime URL', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('window', { open: () => null });
  expect(await openEcosystemView()).toEqual({ ok: false });
  expect(fetch).not.toHaveBeenCalled();
});

test('the transition page requests a local redirect under the initiating agent', async () => {
  const path = DshView.TicketPrefix + crypto.randomUUID();
  const fetch = vi.fn(async (_path: string, _options: RequestInit) => Response.json({ path }));
  vi.stubGlobal('fetch', fetch);
  expect(await requestDshView('analyst')).toBe(path);
  const [route, options] = fetch.mock.calls[0];
  expect(route).toBe(DshView.Route);
  expect(options).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error', body: '{}' });
  const headers = new Headers(options.headers);
  expect(headers.get(AGENT_HEADER)).toBe('analyst');
  expect(headers.get('X-Lobster-Web')).toBe('1');
});

test.each([undefined, '//example.org', 'http://127.0.0.1:4138/?token=private', DshView.TicketPrefix + '../malformed'])(
  'refuses an unexpected redirect instead of opening it',
  async path => {
    vi.stubGlobal('fetch', async () => Response.json({ path }));
    await expect(requestDshView('main')).rejects.toThrow(AgentError.DshUnavailable);
  },
);
