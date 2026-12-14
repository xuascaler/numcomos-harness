import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { startAgent } from './agent';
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
const agent = env.DSH_RUNTIME ? await startAgent(dir, env.DSH_RUNTIME, config.endpoint, config.key, config.model)
  .catch(error => {
    console.error('[Web] DSH startup failed', error.name);
    process.exit(1);
  }) : undefined;
if (stopping) {
  await agent?.close();
} else {
  const server = createBackend(config, process.argv.includes('--local-ui'), agent);
  shutdown = () => { server.close(); };
  server.listen(Number(env.PORT || 8080), env.HOST || '127.0.0.1');
}
