import { createHash, timingSafeEqual } from 'node:crypto';

export type Tenant = { id: string; loginHash: string; workerToken: string };
export const service = (id: string) => 'lobster-u-' + id;
export const hash = (input: string) => createHash('sha256').update(input).digest('hex');

export function owners(input: string): Tenant[] {
  const users: Tenant[] = JSON.parse(input);
  if (!Array.isArray(users) || !users.length) throw new Error('Missing tenants');
  const ids = new Set<string>();
  const secrets = new Set<string>();
  for (const user of users) {
    if (typeof user.id !== 'string' || !/^[a-z][a-z0-9]{0,30}$/.test(user.id) || ids.has(user.id) ||
        typeof user.loginHash !== 'string' || !/^[a-f0-9]{64}$/.test(user.loginHash) ||
        typeof user.workerToken !== 'string' || !/^[a-zA-Z0-9_-]{32,256}$/.test(user.workerToken)) {
      throw new Error('Invalid tenant configuration');
    }
    ids.add(user.id);
    secrets.add(user.loginHash);
    secrets.add(hash(user.workerToken));
  }
  if (secrets.size !== users.length * 2) throw new Error('Reused credentials');
  return users;
}

export function authenticate(users: Tenant[], auth?: string) {
  if (!auth?.startsWith('Bearer ') || auth.length < 39) return;
  const digest = Buffer.from(hash(auth.slice(7)), 'hex');
  return users.find(u => timingSafeEqual(digest, Buffer.from(u.loginHash, 'hex')));
}
