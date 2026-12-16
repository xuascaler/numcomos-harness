import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test, vi } from 'vitest';

import { Route } from '../contract';
import { compose, Density, type Manifest, newer, Palette, PluginAction as Action, PluginEvent, PluginQuery, revisionKey, Signal, Slot, type Snapshot, Tab, validManifest, Widget } from '../uiPlugins';
import { platform } from './platform';
import { deliverPluginAlerts, prunePluginAlerts } from './pluginHealth';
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
    const preview = async (account: string, query: string) => {
      const base = 'http://127.0.0.1:' + (managers[0].server.address() as AddressInfo).port;
      return fetch(base + Route.uiPlugins + '?' + query + '=' + id, {
        headers: { authorization: 'Bearer ' + secret + account },
      });
    };
    expect((await preview(user, PluginQuery.history)).status).toBe(403);
    expect((await preview(user, PluginQuery.audience)).status).toBe(403);
    const eligible = await (await preview(admin, PluginQuery.audience)).json();
    expect(eligible.map((a: { owner: string }) => a.owner)).toEqual([admin, user]);
    expect(eligible[0].bucket).toBeLessThan(100);
    expect(JSON.stringify(eligible)).not.toContain(secret);
    expect((await first(admin, { ...publish, revision: revision + 4 })).status).toBe(200);
    const stage = { action: Action.stage, revision: revision + 5, manifest: next, audience: { percent: 0, accounts: [admin] } };
    expect((await first(admin, { ...stage, audience: { percent: 0, accounts: ['absent'] } })).status).toBe(400);
    const trial = await (await first(admin, stage)).json();
    expect(trial.items.at(-1).rollout.included).toBe(true);
    const outside: Snapshot = await (await second(user)).json();
    expect(outside.items.at(-1)).toEqual({ enabled: true, manifest: publish.manifest });
    expect(JSON.stringify(outside)).not.toContain(admin);
    expect((await second(user, { action: Action.promote, id, version: next.version, revision: trial.revision })).status).toBe(403);
    const expand = { action: Action.audience, id, version: next.version, revision: trial.revision,
      audience: { percent: 0, accounts: [user] } };
    const adjusted = await (await second(admin, expand)).json();
    expect(adjusted.items.at(-1).rollout.included).toBe(false);
    const inside: Snapshot = await (await first(user, undefined, revisionKey(outside))).json();
    expect(inside.items.at(-1)).toEqual({ enabled: true, manifest: next });
    expect((await second(user, undefined, revisionKey(inside))).status).toBe(204);
    const promote = { action: Action.promote, id, version: next.version, revision: adjusted.revision };
    const race = await Promise.all([first(admin, promote), second(admin, { ...promote, action: Action.withdraw })]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    const history = await (await preview(admin, PluginQuery.history)).json();
    expect(history.releases.map((r: { manifest: Manifest }) => r.manifest)).toEqual([next, publish.manifest]);
    expect(history.releases[0].actor).toBe(admin);
    const audit = await sql`SELECT action,target FROM lobster_audit WHERE actor=${admin} ORDER BY id`;
    expect(audit).toHaveLength(8);
    expect(audit[5].target).toContain(admin);
    expect(audit[6].target).toContain(user);
    expect((await first(admin, { action: Action.remove, id, revision: history.revision })).status).toBe(200);
    expect((await preview(admin, PluginQuery.history)).status).toBe(404);
    expect(address).not.toHaveBeenCalled();
  } finally {
    for (const manager of managers) {
      manager.server.close();
      await manager.close();
    }
    await sql.end();
  }
});

test.skipIf(!database)('only enrolled accounts contribute once, with atomic withdrawal and leased alert retries', async () => {
  const stamp = Date.now();
  const admin = 'healthadmin' + stamp, user = 'tester' + stamp, outside = 'outside' + stamp;
  const secret = 'test-'.repeat(9) + stamp;
  const users = [admin, user, outside].map(id => ({ id, loginHash: hash(secret + id), workerToken: secret + id + 'w' }));
  const address = vi.fn(() => 'http://127.0.0.1:1');
  const options = { database: database!, users, admins: [admin], idleMs: 60000, address };
  const sql = postgres(database!);
  const managers = [await platform(options), await platform(options)];
  const id = 'health-' + stamp;
  try {
    const [first, second] = await Promise.all(managers.map(async ({ server }) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      return (account: string, body?: object, route: string = Route.pluginHealth) => fetch(base + route, {
        headers: { authorization: 'Bearer ' + secret + account }, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      });
    }));
    const publish = (body?: object) => first(admin, body, Route.uiPlugins);
    const { revision } = await (await publish()).json();
    const stable = { ...manifest, id };
    const version = '2.0.0';
    expect((await publish({ revision, action: Action.publish, manifest: stable })).status).toBe(200);
    const policy = { minimum: 2, failurePercent: 50, autoRollback: false };
    const audience = { accounts: [admin, user], percent: 0, policy };
    const stage = { action: Action.stage, manifest: { ...stable, version }, audience, revision: revision + 1 };
    for (const invalid of [{ minimum: 1 }, { failurePercent: 101 }, { autoRollback: 'true' }, { code: 1 }]) {
      expect((await publish({ ...stage, audience: { ...audience, policy: { ...policy, ...invalid } } })).status).toBe(400);
    }
    const trial = await (await publish(stage)).json();
    const signal = { ...trial.checks[0], event: Signal.issue };
    expect((await first(user)).status).toBe(403);
    expect((await first(outside, signal)).status).toBe(409);
    expect((await first(user, { ...signal, version: '0.0.1' })).status).toBe(409);
    expect((await first(user, { ...signal, text: 'do not store' })).status).toBe(400);
    await Promise.all([first(user, signal), second(user, signal), second(user, { ...signal, event: Signal.failed })]);
    const stats = async () => (await first(admin)).json();
    expect((await stats()).current).toContainEqual(expect.objectContaining({ id, reported: 1, failed: 1, issues: 1 }));
    await first(admin, { ...signal, event: Signal.used });
    const before = await stats();
    expect(before.current).toContainEqual(expect.objectContaining({ id, reported: 2, failed: 1, used: 1, applied: 1 }));
    expect(before.alerts[0]).toMatchObject({ id, rolledBack: false, queued: false });
    expect(JSON.stringify(before)).not.toContain(user);
    await sql`UPDATE lobster_plugin_alerts SET at=0 WHERE plugin=${id}`;
    await prunePluginAlerts(sql);
    await second(admin, signal);
    expect((await stats()).alerts.some((a: { id: string }) => a.id === id)).toBe(false);
    expect(await sql`SELECT 1 FROM lobster_plugin_alerts WHERE plugin=${id} AND at=0`).toHaveLength(1);
    const reset = await (await publish({ action: Action.audience, id, version, revision: trial.revision,
      audience: { ...audience, policy: { ...policy, autoRollback: true } } })).json();
    expect((await first(user, signal)).status).toBe(409);
    expect((await stats()).current[0].reported).toBe(0);
    await prunePluginAlerts(sql);
    expect(await sql`SELECT 1 FROM lobster_plugin_alerts WHERE plugin=${id}`).toHaveLength(0);
    const next = { ...reset.checks[0], event: Signal.applied };
    await first(admin, next);
    const race = await Promise.all([first(user, { ...next, event: Signal.failed }), second(user, { ...next, event: Signal.issue })]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    const after = await stats();
    expect(after.current).toEqual([]);
    expect(after.alerts[0]).toMatchObject({ id, reported: 2, failed: 1, rolledBack: true });
    const restored = await (await publish()).json();
    expect(restored.items.at(-1).manifest).toEqual(stable);
    expect(restored.revision).toBe(reset.revision + 1);
    expect(await sql`SELECT 1 FROM lobster_plugin_reports WHERE plugin=${id}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM lobster_audit WHERE action=${PluginEvent.autoRollback} AND target LIKE ${id + '@%'}`).toHaveLength(1);
    expect((await publish({ action: Action.remove, id, revision: restored.revision })).status).toBe(200);
    expect(address).not.toHaveBeenCalled();

    const now = Date.now() + 86400000;
    await sql`UPDATE lobster_plugin_alerts SET retry=${now} WHERE plugin=${id} AND batch=${next.batch}`;
    const send = vi.fn().mockResolvedValueOnce(new Response(null, { status: 502 })).mockResolvedValue(new Response());
    vi.stubGlobal('fetch', send);
    const deliver = (at: number) => deliverPluginAlerts(sql, 'https://webhook.invalid', at);
    await Promise.all([deliver(now), deliver(now)]);
    await deliver(now + 59000);
    expect(send).toHaveBeenCalledTimes(1);
    await deliver(now + 60000);
    await deliver(now + 120000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1][1].body)).toMatchObject({ id, rolledBack: true });
    expect(send.mock.calls[1][1].body).not.toContain(user);
  } finally {
    vi.unstubAllGlobals();
    await sql`DELETE FROM lobster_plugin_alerts WHERE plugin=${id}`;
    for (const manager of managers) {
      manager.server.close();
      await manager.close();
    }
    await sql.end();
  }
});
