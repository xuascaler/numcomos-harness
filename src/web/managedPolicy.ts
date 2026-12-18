import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';

import { modelGateway } from '../../apps/web/api/modelGateway';
import type { Metrics } from '../../apps/web/contract';
import { ManagedWeb as M } from '../shared/localWeb/managed';
import { Media, type MediaModel } from '../shared/localWeb/media';
import type { ModelConfig } from './agent/config';
import type { ManagedMedia } from './media/managed';

type Pin = { slug: string; version: string; content: string; digest: string };
type Policy = { owner: string; paused: boolean; selected: string | null; skills: Pin[]; media?: MediaModel[] };
export type ManagedPolicy = Awaited<ReturnType<typeof managedPolicy>>;

export function sharedInstructions(pins: Pin[]) {
  if (!Array.isArray(pins) || pins.length > 16 || Buffer.byteLength(JSON.stringify(pins)) > 131072) {
    throw new Error('Invalid shared skill list');
  }
  return pins.map(pin => {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(pin.slug) || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(pin.version) ||
        typeof pin.content !== 'string' || createHash('sha256').update(pin.content).digest('hex') !== pin.digest) {
      throw new Error('Invalid shared skill');
    }
    return '## ' + pin.slug + ' @ ' + pin.version + '\n' + pin.content;
  }).join('\n\n');
}

// Every model client in this process (including DSH, IM and scheduled turns)
// receives only a per-boot loopback credential. Refresh pins before admission.
export async function managedPolicy(env: NodeJS.ProcessEnv) {
  const { WEB_TOKEN: token = '', RUNTIME_OWNER: owner = '', MODEL_CONTROL_URL: control = 'http://lobster-api:8080',
    MODEL: primary = '', MODEL_ENDPOINT: endpoint = '', MODEL_API_KEY: key = '' } = env;
  if (!owner || !token || ((primary || endpoint || key) && !(primary && endpoint && key))) {
    throw new Error('Incomplete managed model configuration');
  }
  const models = primary ? [...new Set([primary, ...(env.MODEL_ALLOWLIST ?? '').split(',').map(id => id.trim()).filter(Boolean)])] : [];
  const model: ModelConfig = { model: primary, models, baseUrl: 'https://unconfigured.invalid/v1', apiKey: '' };
  let paused = true;
  let catalog: MediaModel[] = [];
  const media: ManagedMedia = {
    models: () => paused ? [] : catalog,
    async request(query, signal, body) {
      if (paused) throw new Error('Managed runtime paused');
      const response = await fetch(new URL(Media.Internal + query, control), {
        method: body ? 'POST' : 'GET', redirect: 'error', body: body && JSON.stringify(body),
        headers: { authorization: 'Bearer ' + token, [M.Owner]: owner, 'Content-Type': 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Media request refused');
      }
      return response.json();
    },
  };
  let pending: Promise<string> | undefined;
  function refresh() {
    return pending ??= (async () => {
      const reply = await fetch(new URL(M.Policy, control), { redirect: 'error', signal: AbortSignal.timeout(4500),
        headers: { authorization: 'Bearer ' + token, [M.Owner]: owner } });
      if (!reply.ok) {
        await reply.body?.cancel();
        throw new Error('Unavailable platform policy');
      }
      const policy = await reply.json() as Policy;
      if (policy.owner !== owner || typeof policy.paused !== 'boolean') throw new Error('Invalid policy');
      const instructions = sharedInstructions(policy.skills);
      model.model = policy.selected && models.includes(policy.selected) ? policy.selected : primary;
      paused = policy.paused;
      catalog = policy.media ?? [];
      return instructions;
    })().catch(error => { paused = true; throw error; }).finally(() => { pending = undefined; });
  }
  const gateway = primary ? await modelGateway({
    control, owner, token, primary: { endpoint, key, provider: env.MODEL_PROVIDER_ID || new URL(endpoint).origin },
    output: Number(env.MODEL_RESERVE_OUTPUT || 4096), prices: JSON.parse(env.MODEL_PRICING || '{}'),
    streamUsage: env.MODEL_STREAM_USAGE !== 'false',
    fallback: env.MODEL_FALLBACK_URL ? { endpoint: env.MODEL_FALLBACK_URL, provider: new URL(env.MODEL_FALLBACK_URL).origin,
      key: env.MODEL_FALLBACK_KEY ?? '', models: (env.MODEL_FALLBACK_MODELS ?? '').split(',').filter(Boolean) } : undefined,
    instructions: async id => models.includes(id) ? refresh() : undefined,
  }) : undefined;
  if (gateway) {
    model.apiKey = gateway.key;
    model.baseUrl = gateway.endpoint.replace(/\/chat\/completions$/, '');
  }
  for (const name of ['WEB_TOKEN', 'MODEL_API_KEY', 'MODEL_FALLBACK_KEY', 'OPENAI_API_KEY']) delete env[name];
  const poll = () => refresh().catch(() => { /* Suspended until the directory is available. */ });
  void poll();
  const timer = setInterval(() => void poll(), 5000);
  timer.unref();
  function report(tasks: number, running: number, mcp: number, runs: Pick<Metrics, 'done' | 'failed' | 'cancelled' | 'recent'>) {
    let usage;
    try { usage = statfsSync(env.LOBSTER_WEB_DISK!); } catch { /* Metric unavailable. */ }
    const metrics: Metrics = {
      model: model.model, models, tasks, running, mcp, review: 0, ...runs,
      memory: process.memoryUsage().rss, memoryLimit: null, cpu: null, cpuLimit: null,
      capacity: usage ? usage.bsize * usage.blocks : null, storage: usage ? usage.bsize * (usage.blocks - usage.bfree) : null,
      usage: [], tools: [],
    };
    return { model: model.model, defaultModel: primary, paused, metrics };
  }
  return { model, media, report, paused: () => paused, close() { clearInterval(timer); gateway?.close(); } };
}
