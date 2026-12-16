import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Route } from '../contract';
import { compose, Density, type Manifest, newer, Palette, PluginAction as Action, revisionKey, Slot, type Snapshot, Tab, validManifest, Widget } from '../uiPlugins';
import { platform } from './platform';
import { hash } from './tenants';

const prompt = { type: Widget.prompt, slot: Slot.composer, label: 'Summarize', text: { zh: '总结', en: 'Summarize' } };
const manifest: Manifest = {
  apiVersion: 1, id: 'desk', name: 'Test desk', version: '1.2.0',
  appearance: { palette: Palette.blue, density: Density.compact },
  widgets: [prompt, { type: Widget.open, slot: Slot.sidebar, target: Tab.files, label: 'Browse' }],
};

test('UI manifests reject executable properties, unknown targets, missing translations and oversized inputs', () => {
  expect(validManifest(manifest)).toBe(true);
  for (const bad of [
    null, [], { ...manifest, apiVersion: 2 }, { ...manifest, id: '../desk' }, { ...manifest, version: '1.02.0' },
    { ...manifest, name: { en: 'Name' } }, { ...manifest, appearance: { css: 'display:none' } },
    { ...manifest, appearance: { palette: 'constructor' } }, { ...manifest, appearance: {}, widgets: [] },
    { ...manifest, widgets: [{ ...prompt, onClick: 'script' }] },
    { ...manifest, widgets: [{ ...prompt, slot: 'approval' }] },
    { ...manifest, widgets: [{ ...prompt, type: 'script' }] },
    { ...manifest, widgets: [{ slot: Slot.composer, type: Widget.open, label: 'Test', target: 'https://example.org' }] },
    { ...manifest, widgets: Array(9).fill(prompt) },
    { ...manifest, widgets: Array(8).fill({ ...prompt, text: '测'.repeat(1000) }) },
    { ...manifest, ...JSON.parse('{"__proto__":{}}') },
  ]) expect(validManifest(bad)).toBe(false);
});

test('composition respects installation order per field and restores underlying appearance on disable', () => {
  const first = { manifest, enabled: true };
  const second = { enabled: true, manifest: { ...manifest, id: 'accent', widgets: undefined, appearance: { palette: Palette.plum } } };
  const both = compose([first, second]);
  expect(both.appearance).toEqual({ palette: Palette.plum, density: Density.compact });
  expect(both.widgets.map(w => w.item)).toEqual(manifest.widgets);
  expect(compose([first, { ...second, enabled: false }]).appearance).toEqual(manifest.appearance);
  expect(compose([{ ...first, enabled: false }])).toEqual({ appearance: {}, widgets: [] });
  expect(newer('1.10.0', '1.9.0')).toBe(true);
  expect(newer('1.10.1', '2.0.0')).toBe(false);
});

const database = process.env.TEST_DATABASE_URL;
test.skipIf(!database)('two controllers serialize UI publications, filter previous and disabled entries and never start a worker', async () => {
  const stamp = Date.now();
  const admin = 'uiadmin' + stamp, user = 'uimember' + stamp;
  const secret = 'p'.repeat(40) + stamp;
  const users = [admin, user].map(id => ({ id, loginHash: hash(secret + id), workerToken: secret + id + 'w' }));
  const address = vi.fn(() => 'http://127.0.0.1:1');
  const options = { database: database!, users, admins: [admin], idleMs: 60000, address };
  const sql = postgres(database!);
  const managers = [await platform(options), await platform(options)];
  const id = 'desk-' + stamp;
  try {
    const [first, second] = await Promise.all(managers.map(async ({ server }) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      return (account: string, body?: object, since?: string) => fetch(base + Route.uiPlugins + (since ? '?since=' + since : ''), {
        headers: { authorization: 'Bearer ' + secret + account }, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      });
    }));
    const start: Snapshot = await (await first(admin)).json();
    const { revision } = start;
    const publish = { action: Action.publish, manifest: { ...manifest, id }, revision };
    expect((await second('unknown')).status).toBe(401);
    expect((await second(user, publish)).status).toBe(403);
    expect((await second(admin, { ...publish, manifest: {} })).status).toBe(400);
    const results = await Promise.all([first(admin, publish), second(admin, publish)]);
    expect(results.map(res => res.status).sort()).toEqual([200, 409]);
    const next = { ...manifest, id, version: '1.3.0' };
    const upgraded: Snapshot = await (await first(admin, { ...publish, manifest: next, revision: revision + 1 })).json();
    expect(upgraded.items.at(-1)?.previous).toEqual(publish.manifest);
    const visible: Snapshot = await (await second(user, undefined, revisionKey(upgraded))).json();
    expect(visible.canManage).toBe(false);
    expect(visible.items.at(-1)).toEqual({ manifest: next, enabled: true });
    expect((await first(user, undefined, revisionKey(visible))).status).toBe(204);
    expect((await second(admin, { action: Action.disable, id, revision: revision + 2 })).status).toBe(200);
    const after: Snapshot = await (await first(user, undefined, revisionKey(visible))).json();
    expect(after.items.some(p => p.manifest.id === id)).toBe(false);
    expect((await first(admin, { action: Action.remove, id, revision: revision + 3 })).status).toBe(200);
    const events = await sql`SELECT action,target FROM lobster_audit WHERE actor=${admin} ORDER BY id`;
    expect(events).toHaveLength(4);
    expect(events[1]).toEqual({ action: 'ui-plugin.publish', target: id + '@1.3.0' });
    expect(address).not.toHaveBeenCalled();
  } finally {
    for (const manager of managers) {
      manager.server.close();
      await manager.close();
    }
    await sql.end();
  }
});
