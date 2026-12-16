import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { activeManifest, audienceLimit, compose, historyLimit, type Manifest, Palette, PluginAction as Action, PluginQuery, type Release, type Snapshot } from '../uiPlugins';
import { audienceMember, change, history, type Registry, view } from './pluginReleases';
import { localPlugins } from './uiPlugins';

const id = 'research-desk';
const stable: Manifest = { apiVersion: 1, id, name: 'Original', version: '1.0.0', appearance: { palette: Palette.blue } };
const next: Manifest = { ...stable, version: '1.1.0', name: 'Candidate', appearance: { palette: Palette.teal } };
const empty = { revision: 0, payload: '[]' };
const admin = 'ops';
const allowed = new Set(['pilot', 'other', admin]);
const audience = { percent: 0, accounts: ['pilot'] };
const stage = { action: Action.stage, audience, manifest: next };
const command = (action: Action) => ({ action, id, version: next.version });
function update(row: Registry, data: Record<string, unknown>) {
  const result = change(row, { ...data, revision: row.revision }, admin, allowed);
  if (result.status !== 200) throw new Error('Unexpected status ' + result.status);
  return result.row;
}

test('a new plugin can be piloted before any stable release, withdrawn and promoted from history', () => {
  let row = update(empty, stage);
  expect(view(row, false, 'other').items).toEqual([]);
  expect(view(row, false, 'pilot').items).toEqual([{ enabled: true, manifest: next }]);
  expect(compose(view(row, true, admin).items).appearance).toEqual({});
  expect(compose(view(row, true, 'pilot').items).appearance).toEqual(next.appearance);
  expect(JSON.parse(row.payload)[0].enabled).toBe(false);
  row = update(row, command(Action.withdraw));
  expect(view(row, false, 'pilot').items).toEqual([]);
  expect(history(row, id)?.releases[0]).toMatchObject({ manifest: next, actor: admin, created: expect.any(Number) });
  row = update(row, { ...command(Action.stage), audience });
  row = update(row, command(Action.promote));
  expect(view(row, true, admin).items).toEqual([{ enabled: true, manifest: next }]);
  expect(view(row, false, 'other').items).toEqual([{ enabled: true, manifest: next }]);
  expect(history(row, id)?.releases).toHaveLength(1);
});

test('percentage assignment is deterministic across reads and expands without removing earlier accounts', () => {
  let row = update(empty, { action: Action.publish, manifest: stable });
  row = update(row, { ...stage, audience: { percent: 15, accounts: [admin] } });
  const wide = update(row, { ...command(Action.audience), audience: { percent: 60, accounts: [admin] } });
  let count = 0;
  for (let n = 0; n < 300; n++) {
    const owner = 'user' + n;
    const bucket = audienceMember(id, owner, null).bucket;
    const target = view(row, false, owner).items[0].manifest;
    expect(target).toEqual(bucket < 15 ? next : stable);
    expect(view(wide, false, owner).items[0].manifest).toEqual(bucket < 60 ? next : stable);
    if (target.version === next.version) count++;
  }
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThan(300);
  expect(activeManifest(view(wide, true, admin).items[0])).toEqual(next);
  row = update(wide, { action: Action.disable, id });
  expect(view(row, false, 'pilot').items).toEqual([]);
  row = update(row, command(Action.promote));
  expect(view(row, false, 'other').items).toEqual([]);
  row = update(row, { action: Action.enable, id });
  expect(view(row, false, 'other').items[0].manifest).toEqual(next);
  row = update(row, { action: Action.rollback, id });
  expect(view(row, false, 'other').items[0].manifest).toEqual(stable);
  expect(history(row, id)?.releases.map(r => r.manifest)).toEqual([next, stable]);
});

test('invalid audiences, stale writes, double promotion and accidental full releases are rejected', () => {
  const base = update(empty, { action: Action.publish, manifest: stable });
  const tryStage = (target: unknown) => change(base, { ...stage, audience: target, revision: 1 }, admin, allowed);
  for (const target of [null, {}, { percent: 0, accounts: [] }, { percent: 12, accounts: ['inactive'] },
    { ...audience, percent: -1 }, { ...audience, percent: 100 }, { ...audience, percent: 1.5 },
    { ...audience, accounts: ['pilot','pilot'] }, { ...audience, accounts: Array(audienceLimit + 1).fill('other') },
    { ...audience, all: true }]) expect(tryStage(target).status).toBe(400);
  expect(change(base, { ...stage, action: Action.publish, revision: 1 }, admin, allowed).status).toBe(400);
  expect(change(base, { ...stage, revision: 1 }).status).toBe(403);
  const row = update(base, stage);
  const promote = command(Action.promote);
  for (const data of [{ action: Action.publish, manifest: { ...next, version: '1.2.0' } },
    { action: Action.remove, id }, { ...promote, version: stable.version }, command(Action.restore),
    { action: Action.rollback, id }, { ...promote, revision: 1 }, stage]) {
    expect(change(row, { revision: 2, ...data }, admin, allowed).status).toBe(409);
  }
  expect(change(update(row, promote), { ...promote, revision: 3 }, admin).status).toBe(409);
});

test('retention pins the stable and previous releases across withdrawn trials', () => {
  let row = update(update(empty, { action: Action.publish, manifest: stable }), { action: Action.publish, manifest: next });
  for (let i = 1; i < historyLimit + 4; i++) {
    const manifest = { ...next, version: '2.0.' + i };
    row = update(row, { ...stage, manifest });
    row = update(row, { action: Action.withdraw, id, version: manifest.version });
  }
  const all = history(row, id)!.releases;
  expect(all).toHaveLength(historyLimit);
  expect(all.slice(-2).map(item => item.manifest)).toEqual([next, stable]);
  expect(change(row, { action: Action.restore, version: '2.0.1', id, revision: row.revision }).status).toBe(409);
  expect(change(row, { action: Action.publish, manifest: all[0].manifest, revision: row.revision }).status).toBe(409);
});

test('migration preserves legacy manifests, disabled state, history, and prevents version reuse across restores', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const api = localPlugins(db);
    const original = [{ manifest: next, enabled: false, previous: stable }];
    db.prepare('UPDATE ui_plugins SET revision=11,payload=?').run(JSON.stringify(original));
    const result = api.update({ action: Action.restore, id, version: stable.version, revision: 11 });
    expect(result.snapshot?.items[0]).toEqual({ enabled: false, manifest: stable, previous: next, latestVersion: next.version });
    expect(api.update({ action: Action.publish, manifest: next, revision: 12 }).status).toBe(409);
    const latest = { ...next, version: '2.0.0' };
    expect(api.update({ action: Action.publish, manifest: latest, revision: 12 }).status).toBe(200);
    const reopened = localPlugins(db);
    const records: Release[] = [];
    reopened.get('?' + PluginQuery.history + '=' + id, (status, value) => {
      expect(status).toBe(200);
      records.push(...(value as { releases: Release[] }).releases);
    });
    expect(records.map(item => item.manifest)).toEqual([latest, next, stable]);
    expect(records[1].created).toBeNull();
    expect(reopened.update({ action: Action.remove, id, revision: 13 }).status).toBe(200);
    reopened.get('?' + PluginQuery.history + '=' + id, status => expect(status).toBe(404));
    reopened.get('', (_, snapshot) => expect((snapshot as Snapshot).items).toEqual([]));
  } finally { db.close(); }
});

test('existing trials support monitoring, with a fresh batch after pause and re-enable', () => {
  const legacy = { revision: 8, payload: JSON.stringify([{ manifest: stable, enabled: true,
    rollout: { ...audience, manifest: next } }]) };
  const initial = { id, version: next.version, batch: 0 };
  expect(view(legacy, false, 'pilot').checks).toEqual([initial]);
  expect(view(legacy, false, 'other').checks).toBeUndefined();
  const paused = update(legacy, { action: Action.disable, id });
  expect(view(paused, false, 'pilot').checks).toBeUndefined();
  const resumed = update(paused, { action: Action.enable, id });
  expect(view(resumed, false, 'pilot').checks).toEqual([{ ...initial, batch: resumed.revision }]);
  const another = update(resumed, { action: Action.publish, manifest: { ...stable, id: 'another' } });
  expect(view(another, false, 'pilot').checks).toEqual(view(resumed, false, 'pilot').checks);
  expect(view(update(another, command(Action.promote)), true, 'pilot').checks).toBeUndefined();
});
