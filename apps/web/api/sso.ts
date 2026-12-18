import type { IncomingMessage, ServerResponse } from 'node:http';

import * as oidc from 'openid-client';
import type postgres from 'postgres';

import { Ops, Route } from '../contract';
import { audit } from './center';
import { hash } from './tenants';

export type Provider = { issuer: string; origin: string; client: string; secret: string };
const cookie = { session: '__Host-lobster', flow: '__Host-lobster-flow' } as const;
export const sessionCookie = (key: string) => set(cookie.session, key, 28800);
function read(req: IncomingMessage, name: string) {
  return req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1) ?? '';
}
function set(name: string, value: string, seconds: number) {
  return name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
}

export function singleSignOn(sql: postgres.Sql, provider?: Provider) {
  if (provider && (!provider.client || !provider.secret || new URL(provider.issuer).protocol !== 'https:' ||
    new URL(provider.origin).origin !== provider.origin || !provider.origin.startsWith('https://'))) {
    throw new Error('Invalid OIDC configuration');
  }
  let config: Promise<oidc.Configuration> | undefined;
  function discover(p: Provider) {
    return config ??= oidc.discovery(new URL(p.issuer), p.client, p.secret, undefined,
      { execute: [oidc.enableNonRepudiationChecks] }).catch(error => {
      config = undefined;
      throw error;
    });
  }
  const session = (req: IncomingMessage) => hash(read(req, cookie.session));
  async function logout(req: IncomingMessage, res: ServerResponse) {
    const [loggedOut] = await sql`DELETE FROM lobster_sessions WHERE digest=${session(req)} RETURNING owner`;
    if (loggedOut) await audit(sql, loggedOut.owner, Ops.logout, loggedOut.owner);
    res.setHeader('Set-Cookie', set(cookie.session, '', 0));
  }
  async function redirect(req: IncomingMessage, res: ServerResponse, path: string) {
    if (!provider) return false;
    const target = provider.origin + Route.callback;
    const go = (location: string) => {
      res.writeHead(303, { location, 'referrer-policy': 'no-referrer' });
      res.end();
      return true;
    };
    if (path === Route.login) {
      const client = await discover(provider);
      const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
      const binding = oidc.randomState();
      const url = oidc.buildAuthorizationUrl(client, {
        scope: 'openid', redirect_uri: target, state, nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      });
      await sql`DELETE FROM lobster_flows WHERE expires<=now()`;
      await sql`DELETE FROM lobster_sessions WHERE expires<=now()`;
      await sql`INSERT INTO lobster_flows VALUES(${state},${hash(binding)},${nonce},${verifier},now()+interval '5 minutes')`;
      res.setHeader('Set-Cookie', set(cookie.flow, binding, 300));
      return go(url.href);
    }
    const url = new URL(target);
    url.search = (req.url ?? '').slice(path.length);
    const state = url.searchParams.get('state') ?? '';
    const [flow] = await sql`DELETE FROM lobster_flows WHERE state=${state}
      AND binding=${hash(read(req, cookie.flow))} AND expires>now() RETURNING *`;
    if (!flow) return false;
    const tokens = await oidc.authorizationCodeGrant(await discover(provider), url, {
      expectedState: state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims?.sub || claims.iss !== provider.issuer) return false;
    const key = oidc.randomState();
    const rows = await sql`INSERT INTO lobster_sessions(digest,owner,expires)
      SELECT ${hash(key)},owner,now()+interval '8 hours' FROM lobster_accounts
      WHERE issuer=${claims.iss} AND subject=${claims.sub} AND enabled FOR SHARE RETURNING owner`;
    if (!rows.length) return false;
    await audit(sql, rows[0].owner, Ops.sso, rows[0].owner);
    res.setHeader('Set-Cookie', [sessionCookie(key), set(cookie.flow, '', 0)]);
    return go('/');
  }
  return { session, logout, redirect, sessionKey: (req: IncomingMessage) => read(req, cookie.session) };
}
