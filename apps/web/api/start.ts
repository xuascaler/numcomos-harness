import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { startAgent } from './agent';
import { modelGateway } from './modelGateway';
import { createBackend } from './server';

const env = process.env;
// PID 1 must handle SIGTERM even while DSH is still booting.
let stopping = false;
let shutdown = () => { stopping = true; };
process.once('SIGTERM', () => shutdown());
const dir = resolve(env.DATA_DIR || './data');
mkdirSync(dir, { recursive: true });
const config = {
  owner: env.RUNTIME_OWNER,
  database: join(dir, 'web.sqlite'),
  token: env.WEB_TOKEN || '',
  model: env.MODEL || '',
  endpoint: env.MODEL_ENDPOINT || '',
  key: env.MODEL_API_KEY || '',
};
const gateway = env.MODEL_CONTROL_URL && config.owner ? await modelGateway({
  control: env.MODEL_CONTROL_URL, owner: config.owner, token: config.token,
  primary: { endpoint: config.endpoint, key: config.key, provider: env.MODEL_PROVIDER_ID || new URL(config.endpoint).origin },
  streamUsage: env.MODEL_STREAM_USAGE !== 'false',
  output: Number(env.MODEL_RESERVE_OUTPUT ?? 4096), prices: JSON.parse(env.MODEL_PRICING || '{}'),
  fallback: env.MODEL_FALLBACK_URL ? { endpoint: env.MODEL_FALLBACK_URL, provider: new URL(env.MODEL_FALLBACK_URL).origin,
    key: env.MODEL_FALLBACK_KEY ?? '', models: (env.MODEL_FALLBACK_MODELS ?? '').split(',').filter(Boolean) } : undefined,
}) : undefined;
const upstream = gateway ?? config;
const agent = env.DSH_RUNTIME ? await startAgent(dir, env.DSH_RUNTIME, upstream.endpoint, upstream.key, config.model)
  .catch(error => {
    console.error('[Web] DSH startup failed', error.name);
    process.exit(1);
  }) : undefined;
if (stopping) {
  await agent?.close();
  gateway?.close();
} else {
  const server = createBackend({ ...config, gateway }, process.argv.includes('--local-ui'), agent);
  server.once('close', () => gateway?.close());
  shutdown = () => { server.close(); };
  server.listen(Number(env.PORT || 8080), env.HOST || '127.0.0.1');
}
