import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import postgres from 'postgres';

import { type Account, Management, Route } from '../contract';
import type { Settings } from './kubernetes';
import type { Provider } from './sso';
import { hash, type Tenant } from './tenants';

export type Directory = { settings?: Settings; webhook?: string; users: Tenant[]; admins?: string[]; reserved?: string[]; oidc?: Provider };
export async function migrate(tx: postgres.TransactionSql, options: Directory) {
  const { users, admins = [], reserved = [] } = options;
  if ([...admins, ...reserved].some(id => !users.some(u => u.id === id)) ||
      admins.some(id => reserved.includes(id))) throw new Error('Unknown or reserved admin');
  await tx`CREATE TABLE IF NOT EXISTS lobster_accounts(
    owner text PRIMARY KEY REFERENCES lobster_runtimes ON DELETE CASCADE, label text, admin boolean NOT NULL,
    enabled boolean NOT NULL, login_hash text UNIQUE, issuer text, subject text, seen timestamptz,
    UNIQUE(issuer,subject))`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_flows(state text PRIMARY KEY,binding text,nonce text,
    verifier text,expires timestamptz)`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_sessions(digest text PRIMARY KEY,
    owner text REFERENCES lobster_accounts ON DELETE CASCADE,expires timestamptz)`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_skills(slug text,version text,content text NOT NULL,
    digest text NOT NULL,publisher text NOT NULL,retired boolean DEFAULT false,
    published timestamptz DEFAULT now(),PRIMARY KEY(slug,version))`;
  await tx`CREATE TABLE IF NOT EXISTS lobster_installs(owner text REFERENCES lobster_accounts ON DELETE CASCADE,
    slug text,version text,PRIMARY KEY(owner,slug),FOREIGN KEY(slug,version) REFERENCES lobster_skills)`;
  for (const user of users) {
    const spare = reserved.includes(user.id);
    await tx`INSERT INTO lobster_accounts(owner,label,admin,enabled,login_hash)
      VALUES(${user.id},${spare ? null : user.id},${admins.includes(user.id)},${!spare},${spare ? null : user.loginHash})
      ON CONFLICT(owner) DO NOTHING`;
  }
}
export async function installed(tx: postgres.TransactionSql, owner: string) {
  return await tx`SELECT slug,version,content,digest FROM lobster_installs JOIN lobster_skills USING(slug,version)
    WHERE owner=${owner} AND NOT retired ORDER BY slug`;
}

export async function audit(tx: postgres.Sql | postgres.TransactionSql, actor: string, action: string, target: string) {
  await tx`INSERT INTO lobster_audit(actor,action,target) VALUES(${actor},${action},${target})`;
}

export class Invalid extends Error {}
export async function input(req: IncomingMessage, limit = 65536) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((bytes += chunk.length) > limit) throw new Invalid();
    parts.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(parts).toString());
  if (!data || typeof data !== 'object') throw new Invalid();
  return data as Record<string, unknown>;
}
export function center(sql: postgres.Sql, options: Directory, managed = false) {
  const ids = options.users.map(user => user.id);
  function credential(auth: string | undefined, session: string) {
    if (managed) return sql`owner IN (SELECT owner FROM lobster_sessions WHERE digest=${session} AND expires>now())`;
    return auth !== undefined
        ? sql`login_hash=${auth.startsWith('Bearer ') ? hash(auth.slice(7)) : ''}`
        : sql`issuer=${options.oidc?.issuer ?? ''} AND owner IN
          (SELECT owner FROM lobster_sessions WHERE digest=${session} AND expires>now())`;
  }
  async function identify(req: IncomingMessage, session: string) {
    const [account] = await sql<Account[]>`SELECT owner,admin,label FROM lobster_accounts WHERE enabled
      AND owner IN ${sql(ids)} AND ${credential(req.headers.authorization, session)}`;
    if (account) await sql`UPDATE lobster_accounts SET seen=now() WHERE owner=${account.owner}
      AND (seen IS NULL OR seen<now()-interval '30 seconds')`;
    return account;
  }

  async function handle(path: string, req: IncomingMessage, actor: Account, session: string,
    reply: (code: number, value?: object) => void) {
    const accounts = path === Route.users;
    if (accounts && !actor.admin) return reply(403);
    if (req.method === 'GET') {
      if (accounts) return reply(200, await sql`SELECT owner,label,admin,enabled,subject,issuer,seen,
        login_hash IS NOT NULL AS token FROM lobster_accounts WHERE owner IN ${sql(ids)} ORDER BY owner`);
      return reply(200, await sql`SELECT s.*,i.owner IS NOT NULL AS installed FROM lobster_skills s
        LEFT JOIN lobster_installs i ON i.slug=s.slug AND i.version=s.version AND i.owner=${actor.owner}
        WHERE NOT retired OR ${actor.admin} ORDER BY published DESC`);
    }
    if (req.method !== 'POST') return reply(405);
    try {
      const { action, owner, label, enabled, admin, subject, slug, version, content } = await input(req);
      const result = await sql.begin(async tx => {
        if (accounts) await tx`SELECT pg_advisory_xact_lock(185320617)`;
        // The request body may have arrived after a revocation or role change.
        const [verified] = await tx`SELECT owner FROM lobster_accounts WHERE owner=${actor.owner} AND enabled
          AND admin=${actor.admin} AND ${credential(req.headers.authorization, session)} FOR UPDATE`;
        if (!verified) return null;
        if (accounts) {
          if (typeof owner !== 'string' || !ids.includes(owner)) throw new Invalid();
          const [current] = await tx`SELECT * FROM lobster_accounts WHERE owner=${owner} FOR UPDATE`;
          if (!current || (owner === actor.owner && action !== Management.rotate &&
            !(action === Management.save && enabled === true && admin === true && current.login_hash))) throw new Invalid();
          if (typeof action !== 'string') throw new Invalid();
          await audit(tx, actor.owner, action, owner);
          await tx`DELETE FROM lobster_sessions WHERE owner=${owner}`;
          if (action === Management.rotate && current.enabled) {
            const token = randomBytes(32).toString('hex');
            await tx`UPDATE lobster_accounts SET login_hash=${hash(token)} WHERE owner=${owner}`;
            return { token };
          }
          if (action === Management.revoke) {
            await tx`UPDATE lobster_accounts SET login_hash=NULL WHERE owner=${owner}`;
            return {};
          }
          if (action !== Management.save || typeof label !== 'string' || !label.trim() || label.length > 80 ||
            typeof enabled !== 'boolean' || typeof admin !== 'boolean' || typeof subject !== 'string' ||
            subject.length > 255 || (subject && !options.oidc)) throw new Invalid();
          await tx`UPDATE lobster_accounts SET label=${label.trim()},enabled=${enabled},admin=${admin},
            subject=${subject || null},issuer=${subject ? options.oidc!.issuer : null},
            login_hash=CASE WHEN ${enabled} THEN login_hash ELSE NULL END WHERE owner=${owner}`;
          if (!enabled) {
            await tx`UPDATE lobster_runtimes SET prewarm_at=0,warm_until=0,hits=0 WHERE owner=${owner}`;
          }
          if (enabled && !current.enabled && !managed) {
            await tx`UPDATE lobster_runtimes SET next_due=0 WHERE owner=${owner} AND sleeping`;
          }
          if (!(await tx`SELECT 1 FROM lobster_accounts WHERE admin AND enabled AND owner IN ${tx(ids)}
            AND (login_hash IS NOT NULL OR issuer=${options.oidc?.issuer ?? ''})`).length) throw new Invalid();
          return {};
        }
        if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(slug) ||
            typeof version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) throw new Invalid();
        if (action === Management.publish && actor.admin) {
          if (typeof content !== 'string' || !content.trim() || content.length > 8192) throw new Invalid();
          await tx`INSERT INTO lobster_skills(slug,version,content,digest,publisher)
            VALUES(${slug},${version},${content},${hash(content)},${actor.owner})`;
        } else if (action === Management.retire && actor.admin) {
          await tx`UPDATE lobster_skills SET retired=true WHERE slug=${slug} AND version=${version}`;
          await tx`DELETE FROM lobster_installs WHERE slug=${slug} AND version=${version}`;
        } else if (action === Management.install || action === Management.remove) {
          if (action === Management.remove) {
            await tx`DELETE FROM lobster_installs WHERE owner=${actor.owner} AND slug=${slug} AND version=${version}`;
          } else {
            if (!(await tx`SELECT 1 FROM lobster_skills WHERE slug=${slug} AND version=${version}
              AND NOT retired FOR SHARE`).length) throw new Invalid();
            await tx`INSERT INTO lobster_installs VALUES(${actor.owner},${slug},${version})
              ON CONFLICT(owner,slug) DO UPDATE SET version=excluded.version`;
            const pins = await installed(tx, actor.owner);
            if (pins.length > 16 || JSON.stringify(pins).length > 32768) throw new Invalid();
          }
        } else return null;
        await audit(tx, actor.owner, action, slug + '@' + version);
        return {};
      });
      return result ? reply(200, result) : reply(403);
    } catch (error) {
      if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
      if (error instanceof postgres.PostgresError && error.code === '23505') return reply(409);
      throw error;
    }
  }
  async function verifyMember(tx: postgres.TransactionSql, req: IncomingMessage, session: string, owner: string) {
    return !!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${owner} AND enabled
      AND ${credential(req.headers.authorization, session)} FOR SHARE`).length;
  }
  async function verifyAdmin(tx: postgres.TransactionSql, req: IncomingMessage, session: string, owner: string) {
    return !!(await tx`SELECT 1 FROM lobster_accounts WHERE owner=${owner} AND enabled AND admin
      AND ${credential(req.headers.authorization, session)} FOR SHARE`).length;
  }
  return { identify, handle, verifyAdmin, verifyMember };
}
