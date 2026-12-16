// Shared, data-only interface. Plugins cannot supply DOM attributes, CSS, code or URLs.
export const Slot = { sidebar: 'sidebar', banner: 'banner', welcome: 'welcome', composer: 'composer' } as const;
export type Slot = typeof Slot[keyof typeof Slot];
export const Tab = { files: 'files', tasks: 'tasks', runs: 'runs', extensions: 'extensions' } as const;
export type Tab = typeof Tab[keyof typeof Tab];
export const Widget = { note: 'note', prompt: 'prompt', open: 'open' } as const;
export const Palette = { teal: 'teal', blue: 'blue', plum: 'plum', original: 'original' } as const;
export const Density = { compact: 'compact', normal: 'normal' } as const;
export const Width = { wide: 'wide', normal: 'normal' } as const;
export const PluginAction = {
  stage: 'stage', audience: 'audience', promote: 'promote', withdraw: 'withdraw', restore: 'restore',
  publish: 'publish', enable: 'enable', disable: 'disable', rollback: 'rollback', remove: 'remove',
} as const;
export type PluginAction = typeof PluginAction[keyof typeof PluginAction];
export const historyLimit = 20;
export const audienceLimit = 128;
export const PluginQuery = { history: 'history', audience: 'audience' } as const;
export const manifestLimit = 16384;
export const widgetLimit = 8;
export const pluginLimit = 12;
export type Label = string | { zh: string; en: string };
type Appearance = {
  palette?: keyof typeof Palette;
  density?: keyof typeof Density;
  width?: keyof typeof Width;
  welcome?: Label;
};
export type Item = { slot: Slot; label: Label } & (
  | { type: typeof Widget.note }
  | { type: typeof Widget.prompt; text: Label }
  | { type: typeof Widget.open; target: Tab }
);
export type Manifest = {
  apiVersion: 1; id: string; version: string; name: Label;
  appearance?: Appearance; widgets?: Item[];
};
export type RolloutPolicy = { minimum: number; failurePercent: number; autoRollback: boolean };
export const defaultPolicy: RolloutPolicy = { minimum: 5, failurePercent: 20, autoRollback: false };
export function validPolicy(value: unknown): value is RolloutPolicy {
  return fields(value, ['minimum', 'failurePercent', 'autoRollback'])
    && typeof value.minimum === 'number' && Number.isInteger(value.minimum) && value.minimum >= 2 && value.minimum <= 10000
    && typeof value.failurePercent === 'number' && Number.isInteger(value.failurePercent)
    && value.failurePercent >= 1 && value.failurePercent <= 100 && typeof value.autoRollback === 'boolean';
}
export type Audience = { percent: number; accounts: string[]; policy?: RolloutPolicy };
export const PluginEvent = { alert: 'ui-plugin.alert', autoRollback: 'ui-plugin.autoRollback' } as const;
export const Signal = { applied: 'applied', used: 'used', failed: 'failed', issue: 'issue' } as const;
export type Signal = typeof Signal[keyof typeof Signal];
export type Trial = { id: string; version: string; batch: number };
export type TrialMetrics = Trial & {
  reported: number; applied: number; used: number; failed: number; issues: number; policy: RolloutPolicy;
};
export type TrialAlert = TrialMetrics & { at: number; rolledBack: boolean; delivered: boolean; queued: boolean };
export type PluginHealth = { current: TrialMetrics[]; alerts: TrialAlert[]; webhook: boolean };
export type AudienceMember = { owner: string; label: string | null; bucket: number };
export type Release = { manifest: Manifest; actor: string | null; created: number | null };
export type Plugin = {
  manifest: Manifest; enabled: boolean; previous?: Manifest;
  latestVersion?: string; unpublished?: boolean;
  rollout?: Audience & { manifest: Manifest; included: boolean; batch?: number };
};
export function inAudience(member: AudienceMember, audience: Audience) {
  return member.bucket < audience.percent || audience.accounts.includes(member.owner);
}
export function activeManifest(plugin: Plugin) {
  if (!plugin.enabled) return;
  if (plugin.rollout?.included) return plugin.rollout.manifest;
  return plugin.unpublished ? undefined : plugin.manifest;
}
export function validPluginId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value);
}
export type Snapshot = { revision: number; canManage: boolean; items: Plugin[]; checks?: Trial[] };

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}
const words = (value: unknown, max: number) => typeof value === 'string' && value.length <= max && !!value.trim();
function label(value: unknown, max: number) {
  return words(value, max) || (fields(value, ['zh', 'en']) && words(value.zh, max) && words(value.en, max));
}
function member(value: unknown, options: Record<string, string>) {
  return typeof value === 'string' && Object.values(options).includes(value);
}
function widget(item: unknown) {
  if (!fields(item, ['slot', 'type', 'label', 'text', 'target']) || !member(item.slot, Slot) || !label(item.label, 96)) return false;
  switch (item.type) {
    case Widget.note: return item.text === undefined && item.target === undefined;
    case Widget.prompt: return label(item.text, 2000) && item.target === undefined;
    case Widget.open: return item.text === undefined && member(item.target, Tab);
    default: return false;
  }
}
export function validManifest(value: unknown): value is Manifest {
  if (!fields(value, ['apiVersion', 'id', 'version', 'name', 'appearance', 'widgets'])
    || value.apiVersion !== 1 || !label(value.name, 64)
    || !validPluginId(value.id)
    || typeof value.version !== 'string' || !/^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(value.version)) return false;
  const { appearance: a, widgets } = value;
  if (a !== undefined && (!fields(a, ['palette', 'density', 'width', 'welcome'])
    || !Object.keys(a).length || (a.palette !== undefined && !member(a.palette, Palette))
    || (a.width !== undefined && !member(a.width, Width))
    || (a.density !== undefined && !member(a.density, Density))
    || (a.welcome !== undefined && !label(a.welcome, 100)))) return false;
  if (widgets !== undefined && (!Array.isArray(widgets) || !widgets.length || widgets.length > widgetLimit || !widgets.every(widget))) return false;
  return !!(a || widgets) && new TextEncoder().encode(JSON.stringify(value)).length <= manifestLimit;
}
export function newer(version: string, current: string) {
  const before = current.split('.').map(Number);
  const delta = version.split('.').map((part, i) => Number(part) - before[i]);
  return (delta.find(n => n !== 0) ?? 0) > 0;
}
export function compose(items: Plugin[]) {
  const appearance: Appearance = {};
  const widgets: { key: string; id: string; name: Label; item: Item }[] = [];
  for (const plugin of items) {
    const manifest = activeManifest(plugin);
    if (!manifest) continue;
    Object.assign(appearance, manifest.appearance);
    manifest.widgets?.forEach((item, i) => widgets.push({ id: manifest.id, key: manifest.id + '-' + i, name: manifest.name, item }));
  }
  return { appearance, widgets };
}
export function revisionKey({ revision, canManage }: Pick<Snapshot, 'revision' | 'canManage'>) {
  return String(revision) + (canManage ? '.admin' : '.user');
}
