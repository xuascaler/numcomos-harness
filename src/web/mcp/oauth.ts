import { once } from 'node:events';
import { createServer } from 'node:http';

import { DEFAULT_MCP_OAUTH_CLIENT_ID, McpOAuthManager, type McpOAuthStoragePort } from '../../main/mcp/mcpOAuthManager';
import { McpOAuthErrorCode, McpOAuthState } from '../../shared/mcp/auth';
import { Loopback } from '../http';
import { McpError } from './constants';
import { endpoint } from './transport';

const CALLBACK = '/oauth/callback';
const TIMEOUT = 300_000;

// Mirror the desktop loopback PKCE flow, with server-bound storage supplied
// by the profile so refresh and logout also update the encrypted credentials.
export function createLogin(id: string, address: string, storage: McpOAuthStoragePort) {
  const controller = new AbortController();
  const { signal } = controller;
  const source = new URL(endpoint(address));
  const check = (value: string) => {
    const url = new URL(value);
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && url.origin !== source.origin)) {
      throw new Error(McpError.Invalid);
    }
    return url;
  };
  const manager = new McpOAuthManager({
    storage,
    fetcher: (url, init) => fetch(check(url), {
      ...init, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000), ...(init?.signal ? [init.signal] : [])]),
    }),
  });

  let expected = '';
  let redirectUri = '';
  const callback = Promise.withResolvers<string>();
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (!expected || req.method !== 'GET' || req.headers.host !== new URL(redirectUri).host
      || !req.url?.startsWith(CALLBACK + '?')) return res.writeHead(404).end();
    const params = new URL(req.url, redirectUri).searchParams;
    if (params.get('state') !== expected) return res.writeHead(400).end();
    const code = params.get('code');
    res.writeHead(204).end();
    callback.resolve(code || '');
    server.close();
  });
  function cleanup() {
    if (expected) manager.discardPkceFlow(expected);
    expected = '';
    server.close();
    server.closeAllConnections();
    clearTimeout(timer);
  }
  function cancel() {
    controller.abort();
    callback.resolve('');
    cleanup();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    async begin() {
      timer = setTimeout(cancel, TIMEOUT);
      const done = once(server, 'listening', { signal });
      server.listen(0, Loopback);
      await done;
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error(McpError.Failed);
      redirectUri = 'http://' + Loopback + ':' + addr.port + CALLBACK;
      const metadata = await manager.discoverMetadata(source.href);
      signal.throwIfAborted();
      check(metadata.authorizationEndpoint);
      check(metadata.tokenEndpoint);
      const client = metadata.registrationEndpoint
        ? await manager.registerDynamicClient({ registrationEndpoint: metadata.registrationEndpoint, redirectUri, scope: metadata.defaultScope, signal })
        : { clientId: DEFAULT_MCP_OAUTH_CLIENT_ID };
      signal.throwIfAborted();
      const flow = manager.beginPkceFlow({ ...client, serverId: id, metadata, redirectUri });
      expected = flow.state;
      return flow.authorizationUrl;
    },
    async finish() {
      if (!expected) throw new Error(McpOAuthErrorCode.Cancelled);
      try {
        const code = await callback.promise;
        if (!code || signal.aborted) throw new Error(McpOAuthErrorCode.Cancelled);
        await manager.completePkceFlow(expected, code, signal);
      } finally {
        cleanup();
      }
    },
    get state() {
      if (signal.aborted) return McpOAuthState.Unauthenticated;
      const record = manager.getToken(id);
      if (record && (!record.expiresAtMs || record.expiresAtMs > Date.now() || record.refreshToken)) return McpOAuthState.Authorized;
      return expected ? McpOAuthState.PendingAuthorization : McpOAuthState.RequiresAuthorization;
    },
    async headers() {
      const headers = await manager.resolveAuthorizationHeaders(id);
      if (!headers || signal.aborted) throw new Error(McpError.Credentials);
      return headers;
    },
    signal, cancel,
  };
}
