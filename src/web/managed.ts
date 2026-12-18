import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { ManagedWeb as M, publicOrigin } from '../shared/localWeb/managed';
import { dshRelay } from './managedDsh';

export type ManagedWorker = NonNullable<ReturnType<typeof managedWorker>>;
type Status = () => { busy: boolean; due: number | null };

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

// The DSH sandbox treats /tmp as writable scratch space. Only the persistent
// mount may hold a managed project or agent state, including after a restart.
export function prepareVolume(root: string, owner: string, home: string, disk: string) {
  const base = realpathSync.native(root);
  if (process.platform === 'linux' && inside('/tmp', base)) throw new Error('Temporary runtime volume');
  if (resolve(home) === resolve(disk) || [home, disk].some(dir => dirname(resolve(dir)) !== base)) {
    throw new Error('Invalid workspace location');
  }
  if (existsSync(join(base, 'web.sqlite'))) throw new Error('Managed Local Web requires a separate data volume');
  if (existsSync(join(base, M.ImportLock))) throw new Error('Incomplete volume migration');
  const marker = join(base, M.OwnerFile);
  if (existsSync(marker)) {
    if (readFileSync(marker, 'utf8') !== owner) throw new Error('Incorrect workspace owner');
  } else writeFileSync(marker, owner, { flag: 'wx', mode: 0o600 });
  for (const dir of [home, disk]) {
    const target = resolve(dir);
    if (!existsSync(target)) mkdirSync(target, { mode: 0o700 });
    if (realpathSync.native(target) !== target) throw new Error('Invalid workspace link');
  }
}

export function managedWorker(env: NodeJS.ProcessEnv, status: Status) {
  if (env.LOBSTER_WEB_MANAGED !== '1') return;
  const { RUNTIME_OWNER: owner = '', WEB_TOKEN: token = '' } = env;
  const origin = publicOrigin(env.PUBLIC_ORIGIN ?? '');
  if (!/^[a-z][a-z0-9]{0,30}$/.test(owner) || !/^[a-zA-Z0-9_-]{32,256}$/.test(token) || !env.LOBSTER_WEB_DISK || !env.LOBSTER_WEB_HOME) {
    throw new Error('Missing managed workspace configuration');
  }
  const generation = randomUUID();
  const expected = Buffer.from('Bearer ' + token);
  const relay = dshRelay();
  function authorize(req: Pick<IncomingMessage, 'headers' | 'method' | 'url'>) {
    const { headers, url } = req;
    const actual = Buffer.from(headers.authorization ?? '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)
      || headers[M.Owner] !== owner) return 401;
    if (url === M.Runtime && req.method === 'GET') return 200;
    if (headers[M.Generation] !== generation) return 409;
    if ((url === M.Runtime || url === M.Restart) && req.method === 'POST') return 200;
    if (headers.host !== origin.host || (headers.origin && headers.origin !== origin.origin)
      || !/^[a-f0-9]{64}$/.test(String(headers[M.Binding] ?? ''))) return 403;
    return 200;
  }
  return { owner, generation, origin, authorize, relay, report: () => ({ ...status(), owner, generation }) };
}
