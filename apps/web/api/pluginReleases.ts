import { createHash } from 'node:crypto';

import { activeManifest, type Audience, audienceLimit, type AudienceMember, historyLimit, inAudience, type Manifest, newer, type Plugin, PluginAction as Action, pluginLimit, type Release, type Snapshot, type Trial, validManifest, validPluginId, validPolicy } from '../uiPlugins';

export type Registry = { revision: number; payload: string };
type Entry = {
  // Keep the original fields for the deployed v1 registry. No stable release means
  // enabled stays false for readers which don't implement account targeting.
  manifest: Manifest; enabled: boolean; previous?: Manifest; pendingEnabled?: boolean;
  releases?: Release[];
  rollout?: Audience & { manifest: Manifest; batch?: number };
};
type Result = { status: 400 | 403 | 409 } | {
  status: 200; row: Registry; action: string; target: string;
};

export function audienceMember(id: string, owner: string, label: string | null): AudienceMember {
  // Version and runtime generation deliberately do not affect cohort membership.
  const digest = createHash('sha256').update(id + '\0' + owner).digest();
  return { owner, label, bucket: digest.readUInt32BE() % 100 };
}

function entries(row: Registry): Entry[] {
  return JSON.parse(row.payload);
}

function releases(entry: Entry): Release[] {
  if (entry.releases) return entry.releases;
  const legacy = (manifest: Manifest) => ({ manifest, actor: null, created: null });
  return [legacy(entry.manifest), ...(entry.previous ? [legacy(entry.previous)] : [])];
}

export function history(row: Registry, id: string) {
  const entry = entries(row).find(e => e.manifest.id === id);
  return entry && { revision: row.revision, releases: releases(entry) };
}

export function view(row: Registry, canManage: boolean, actor = ''): Snapshot {
  const items: Plugin[] = [];
  const checks: Trial[] = [];
  for (const entry of entries(row)) {
    const { manifest, enabled, previous, pendingEnabled, rollout } = entry;
    const plugin: Plugin = { manifest, enabled: pendingEnabled ?? enabled };
    if (pendingEnabled !== undefined) plugin.unpublished = true;
    if (rollout) plugin.rollout = { ...rollout, batch: rollout.batch ?? 0, included: inAudience(audienceMember(manifest.id, actor, null), rollout) };
    if (plugin.enabled && plugin.rollout?.included && plugin.rollout.batch !== undefined) {
      checks.push({ id: manifest.id, version: plugin.rollout.manifest.version, batch: plugin.rollout.batch });
    }
    if (canManage) {
      if (previous) plugin.previous = previous;
      const latest = entry.releases?.[0]?.manifest.version;
      if (latest && latest !== manifest.version) plugin.latestVersion = latest;
      items.push(plugin);
    } else {
      const selected = activeManifest(plugin);
      if (selected) items.push({ enabled: true, manifest: selected });
    }
  }
  return { revision: row.revision, canManage, items, ...(checks.length ? { checks } : {}) };
}

function readAudience(input: unknown, allowed: Set<string>): Audience | undefined {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => k !== 'percent' && k !== 'accounts' && k !== 'policy')) return;
  const { percent, accounts, policy } = input as Audience;
  if (policy !== undefined && !validPolicy(policy)) return;
  if (!Number.isInteger(percent) || percent < 0 || percent >= 100 || !Array.isArray(accounts)
    || accounts.length > audienceLimit || (!percent && !accounts.length)
    || !accounts.every(owner => typeof owner === 'string' && allowed.has(owner))
    || new Set(accounts).size !== accounts.length) return;
  return { percent, accounts: [...accounts].sort(), ...(policy && { policy }) };
}

function record(entry: Entry, manifest: Manifest, actor: string | null) {
  const all = [{ manifest, actor, created: Date.now() }, ...releases(entry)];
  // Keep a long-lived stable release and its quick rollback target even after
  // a series of withdrawn trials. The newest record is the version high-water mark.
  const pinned = new Set([entry.manifest.version, entry.previous?.version]);
  while (all.length > historyLimit) {
    const index = all.findLastIndex(item => !pinned.has(item.manifest.version));
    all.splice(index, 1);
  }
  entry.releases = all;
}

function activate(entry: Entry, manifest: Manifest) {
  if (entry.pendingEnabled === undefined) entry.previous = entry.manifest;
  else {
    entry.enabled = entry.pendingEnabled;
    delete entry.pendingEnabled;
  }
  entry.manifest = manifest;
  delete entry.rollout;
}

export function change(row: Registry, data: Record<string, unknown>, actor: string | null = null,
  allowed = new Set<string>()): Result {
  const bad = { status: 400 } as const, conflict = { status: 409 } as const;
  if (!data || !Number.isSafeInteger(data.revision)) return bad;
  if (data.revision !== row.revision) return conflict;
  const { action, manifest, version } = data;
  const staging = action === Action.stage;
  const targeting = staging || action === Action.audience;
  if (!actor && (targeting || action === Action.promote || action === Action.withdraw)) return { status: 403 };
  const audience = targeting ? readAudience(data.audience, allowed) : undefined;
  if (targeting && !audience) return bad;
  const upload = action === Action.publish || (staging && manifest !== undefined);
  const versioned = !upload && (targeting || action === Action.promote || action === Action.withdraw || action === Action.restore);
  const keys = ['action', 'revision', upload ? 'manifest' : 'id'];
  if (targeting) keys.push('audience');
  if (versioned) keys.push('version');
  if (Object.keys(data).some(key => !keys.includes(key)) || (versioned && typeof version !== 'string')) return bad;
  const submitted = upload && validManifest(manifest) ? manifest : undefined;
  if (upload && !submitted) return bad;
  const id = submitted?.id ?? data.id;
  if (!validPluginId(id)) return bad;
  const items = entries(row);
  let entry = items.find(item => item.manifest.id === id);
  const installing = !entry;
  if (!entry) {
    if (!submitted || items.length >= pluginLimit) return conflict;
    entry = { manifest: submitted, enabled: !staging, releases: [] };
    if (staging) entry.pendingEnabled = true;
    items.push(entry);
  }
  entry.releases = releases(entry);
  const trial = entry.rollout;
  let target = entry.manifest;
  if (trial && (staging || action === Action.publish || action === Action.restore
    || action === Action.rollback || action === Action.remove)) return conflict;
  if (action === Action.publish || staging || action === Action.restore) {
    if (submitted) {
      target = submitted;
      const latest = entry.releases[0];
      if (latest && !newer(target.version, latest.manifest.version)) return conflict;
      record(entry, target, actor);
    } else {
      const release = entry.releases.find(item => item.manifest.version === version);
      if (!release || (entry.pendingEnabled === undefined && entry.manifest.version === version)) return conflict;
      target = release.manifest;
    }
    if (audience) {
      if (entry.pendingEnabled !== undefined) entry.manifest = target;
      entry.rollout = { manifest: target, batch: row.revision + 1, ...audience };
    } else if (!installing) activate(entry, target);
  } else if (action === Action.promote || action === Action.withdraw || action === Action.audience) {
    if (!trial || trial.manifest.version !== version) return conflict;
    target = trial.manifest;
    if (action === Action.promote) activate(entry, target);
    else if (action === Action.withdraw) delete entry.rollout;
    else entry.rollout = { manifest: target, batch: row.revision + 1, ...audience! };
  } else if (action === Action.enable || action === Action.disable) {
    if (trial && action === Action.enable && !(entry.pendingEnabled ?? entry.enabled)) trial.batch = row.revision + 1;
    if (entry.pendingEnabled !== undefined) entry.pendingEnabled = action === Action.enable;
    else entry.enabled = action === Action.enable;
  } else if (action === Action.rollback) {
    if (!entry.previous) return conflict;
    entry.manifest = target = entry.previous;
    delete entry.previous;
  } else if (action === Action.remove) {
    items.splice(items.indexOf(entry), 1);
  } else return bad;

  const policy = audience?.policy;
  const scope = audience ? ' · ' + audience.percent + '% + ' + audience.accounts.join(',')
    + (policy ? ` · n=${policy.minimum}, ${policy.failurePercent}%, auto=${policy.autoRollback}` : '') : '';
  return { status: 200, action: 'ui-plugin.' + action, target: id + '@' + target.version + scope,
    row: { revision: row.revision + 1, payload: JSON.stringify(items) } };
}
