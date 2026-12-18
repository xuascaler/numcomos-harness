import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';

import { estimateMcpToolTokens } from '../../main/mcp/mcpToolDiscovery';
import { isMcpToolAllowed } from '../../renderer/services/mcpToolFilter';
import { McpAuthMode, McpOAuthErrorCode, McpOAuthState } from '../../shared/mcp/auth';
import type { WebSecretProtection } from '../agent/modelVault';
import { filterRules, parseConnection, type Server } from './config';
import { MCP_PREFIX, McpError, McpRoute, WebMcpTransport } from './constants';
import { loadMcpMarketplace } from './marketplace';
import { createLogin } from './oauth';
import { createMcpProfile, type McpRecord } from './profile';
import { type Channel, openLocal, remote, type Tool } from './transport';

const Method = { Get: 'GET', Post: 'POST' } as const;
const fail = (error: string, status = 400) => Response.json({ error }, { status });
const oauthRoutes = new Set<string>([McpRoute.OAuthBegin, McpRoute.OAuthCancel, McpRoute.OAuthFinish, McpRoute.OAuthLogout]);

function alias(server: Server, tool: Tool) {
  const fingerprint = createHash('sha256').update(server.revision).update(tool.name).digest('hex').slice(0, 16);
  return MCP_PREFIX + fingerprint + '_' + tool.name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 38);
}

export function createMcpApi(dataDir: string, root: string | (() => string) = dataDir) {
  const profile = createMcpProfile(dataDir);
  const shutdown = new AbortController();
  const channels = new Map<string, Channel>();
  const logins = new Map<string, ReturnType<typeof createLogin>>();
  const get = (id: string) => profile.get(id)?.server;
  const { list } = profile;
  const homeFor = (id: string) => {
    const home = join(dataDir, 'mcp-home', id);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return home;
  };
  let restoring = Promise.resolve();
  function unlock(protection: WebSecretProtection) {
    const records = profile.unlock(protection);
    if (records.length) restoring = Promise.all(records.map(restore)).then(() => {});
  }

  async function restore({ server, values, cwd, oauth }: McpRecord) {
    if (!server.enabled) return;
    if (server.auth && server.url && oauth) logins.set(server.id, createLogin(server.id, server.url, profile.storage(server.id, server.url)));
    // Only a previously confirmed command, authenticated by the profile,
    // may resume. Never launch from unauthenticated SQLite metadata.
    if (server.transportType !== WebMcpTransport.Stdio || !cwd || !values) return;
    let channel: Channel | undefined;
    try {
      const local = await openLocal(server, values, cwd, homeFor(server.id), shutdown.signal);
      channel = local.channel;
      if (!current(server)) return;
      profile.write({ server: { ...server, tools: local.tools }, values, cwd });
      channels.set(server.id, channel);
      channel = undefined;
    } catch {
      // A removed executable must not prevent other connectors from starting.
    } finally { await channel?.close(); }
  }

  const current = (server: Server) => !shutdown.signal.aborted && get(server.id)?.revision === server.revision;
  const active = (server: Server) => {
    if (!server.enabled) return false;
    if (server.transportType === WebMcpTransport.Stdio) return channels.get(server.id)?.closed === false;
    return !Object.keys(server.headers ?? {}).length || !!profile.get(server.id)?.values;
  };
  const authorized = (s: Server) => !s.auth || logins.get(s.id)?.state === McpOAuthState.Authorized;
  function respond() {
    return Response.json({ servers: list().map(server => {
      const { tools, revision: _revision, ...config } = server;
      const enabled = active(server);
      return { ...config, enabled, ready: enabled && authorized(server) && tools.some(tool => isMcpToolAllowed(server.toolFilter, tool.name)) };
    }) });
  }
  function stop(id: string) {
    void channels.get(id)?.close();
    channels.delete(id);
    logins.get(id)?.cancel();
    logins.delete(id);
  }
  function bindings() {
    return list().filter(active).filter(authorized).flatMap(server => server.tools.filter(tool => isMcpToolAllowed(server.toolFilter, tool.name))
      .map(tool => ({ server, tool, name: alias(server, tool) })));
  }

  async function listTools() {
    await restoring;
    return bindings().map(({ server, tool, name }) => {
      const origin = server.url ? new URL(server.url).host : basename(server.command ?? '');
      const label = server.name + ' @ ' + origin;
      return { name, displayName: label + ' / ' + tool.name, description: '[' + label + '] ' + tool.description, inputSchema: tool.inputSchema };
    });
  }

  async function callTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const match = bindings().find(binding => binding.name === name);
    if (!match) throw new Error(McpError.Changed);
    const { server, tool } = match;
    const login = logins.get(server.id);
    const abort = AbortSignal.any([signal, shutdown.signal, ...(login ? [login.signal] : [])]);
    abort.throwIfAborted();
    try {
      if (server.transportType === WebMcpTransport.Stdio) {
        const running = channels.get(server.id);
        if (!running) throw new Error(McpError.Changed);
        return await running.invoke(tool.name, args, abort);
      }
      const headers = { ...profile.get(server.id)?.values, ...(login && await login.headers()) };
      if (!current(server)) throw new Error(McpError.Changed);
      return await remote(server, headers, abort, (channel, deadline) => channel.invoke(tool.name, args, deadline));
    } catch {
      // SDK errors can contain response bodies and authorization challenges.
      throw new Error(McpError.Failed);
    }
  }

  async function authAction(path: string, server: Server) {
    if (!server.auth || !server.url || !active(server)) return fail(McpError.Invalid);
    const { id, url } = server;
    if (path === McpRoute.OAuthCancel || path === McpRoute.OAuthLogout) {
      if (path === McpRoute.OAuthLogout || !authorized(server)) {
        stop(id);
        profile.write({ server: { ...server, tools: [], revision: randomUUID() }, values: profile.get(id)?.values });
      }
      return Response.json({ success: true, state: McpOAuthState.Unauthenticated });
    }
    if (path === McpRoute.OAuthBegin) {
      stop(id);
      profile.write({ server: { ...server, tools: [] }, values: profile.get(id)?.values });
      const session = createLogin(id, url, profile.storage(id, url));
      logins.set(id, session);
      try {
        return Response.json({ url: await session.begin() });
      } catch (error) {
        if (logins.get(id) === session) stop(id);
        throw error;
      }
    }
    const login = logins.get(id);
    const cancelled = () => Response.json({ success: false, code: McpOAuthErrorCode.Cancelled });
    if (!login || login.signal.aborted) return cancelled();
    try {
      await login.finish();
      const headers = { ...profile.get(id)?.values, ...await login.headers() };
      const tools = await remote(server, headers, login.signal, (channel, deadline) => channel.discover(deadline));
      if (!current(server) || login.signal.aborted) return cancelled();
      profile.write({ ...profile.get(id), server: { ...server, tools, revision: randomUUID() } });
      return Response.json({ success: true, state: McpOAuthState.Authorized });
    } catch (error) {
      const wasCancelled = login.signal.aborted || (error instanceof Error && error.message === McpOAuthErrorCode.Cancelled);
      if (login === logins.get(id)) stop(id);
      if (wasCancelled) return cancelled();
      throw error;
    }
  }

  async function handle(request: Request, workingDirectory = root) {
    await restoring;
    let pending: Channel | undefined;
    try {
      const path = new URL(request.url).pathname;
      if (path === McpRoute.Marketplace && request.method === Method.Get) {
        return Response.json(await loadMcpMarketplace(request.signal), { headers: { 'cache-control': 'no-store' } });
      }
      if (path === McpRoute.List && request.method === Method.Get) return respond();
      if (path === McpRoute.OAuthStatus && request.method === Method.Get) {
        const states = list().filter(s => s.auth && active(s)).map(s => [
          s.id, logins.get(s.id)?.state ?? McpOAuthState.RequiresAuthorization,
        ]);
        return Response.json({ success: true, states: Object.fromEntries(states) });
      }
      if (profile.locked) return fail(McpError.Locked, 409);
      if (request.method !== Method.Post) return fail(McpError.Invalid, 405);
      const body = await request.json().catch((): null => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(McpError.Invalid);
      const id = path === McpRoute.Discover ? body.data?.serverId : body.id;
      const previous = typeof id === 'string' ? get(id) : undefined;
      if (path === McpRoute.Create && id !== undefined) return fail(McpError.Invalid);
      if ((!previous && path !== McpRoute.Create && path !== McpRoute.Discover) || (id && !previous)) {
        return fail(McpError.Changed, 404);
      }
      if (previous && oauthRoutes.has(path)) return await authAction(path, previous);
      if (path === McpRoute.Delete) {
        stop(id);
        profile.remove(id);
        return respond();
      }
      if (path === McpRoute.Enabled) {
        if (!previous || typeof body.enabled !== 'boolean') return fail(McpError.Invalid);
        if (!body.enabled) {
          stop(id);
          profile.write({ ...profile.get(id), server: { ...previous, enabled: false, revision: randomUUID(), updatedAt: Date.now() } });
          return respond();
        }
      } else if (path !== McpRoute.Create && path !== McpRoute.Update && path !== McpRoute.Discover) {
        return fail(McpError.Invalid, 404);
      }
      const input = path === McpRoute.Enabled ? previous : body.data;
      if (!input || typeof input !== 'object') return fail(McpError.Invalid);
      const { fields, values } = parseConnection(input, body.confirmation, previous, profile.get(id)?.values);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const preview = path === McpRoute.Discover;
      if (!preview && (!name || name.length > 100)) return fail(McpError.Invalid);
      const started = Date.now();
      const server: Server = {
        id: previous?.id ?? randomUUID(), name, ...fields, tools: [], toolFilter: filterRules(input.toolFilter),
        enabled: path === McpRoute.Enabled || (previous?.enabled ?? true),
        description: typeof input.description === 'string' ? input.description.slice(0, 4096) : '',
        createdAt: previous?.createdAt ?? started, updatedAt: started, revision: randomUUID(), isBuiltIn: false,
      };
      const old = profile.get(id);
      const oauth = server.auth && server.url === previous?.url && server.transportType === previous?.transportType ? old?.oauth : undefined;
      let cwd: string | undefined;
      const signal = AbortSignal.any([request.signal, shutdown.signal]);
      if (server.transportType === WebMcpTransport.Stdio && (preview || server.enabled)) {
        cwd = typeof workingDirectory === 'string' ? workingDirectory : workingDirectory();
        const local = await openLocal(server, values, cwd, homeFor(server.id), signal);
        pending = local.channel;
        server.tools = local.tools;
      } else if (server.url && (preview || server.enabled) && server.auth !== McpAuthMode.OAuth) {
        server.tools = await remote(server, values, signal, (channel, deadline) => channel.discover(deadline));
      } else if (oauth && previous) {
        server.tools = previous.tools;
      }
      if (signal.aborted || (previous && !current(previous))) return fail(McpError.Changed, 409);
      if (preview) {
        return Response.json({ success: true, durationMs: Date.now() - started, tools: server.tools.map(tool => ({
          name: tool.name, description: tool.description, estimatedTokens: estimateMcpToolTokens(tool),
        })) });
      }
      profile.write({ server, values, cwd, oauth });
      stop(server.id);
      if (oauth && server.url && server.enabled) logins.set(server.id, createLogin(server.id, server.url, profile.storage(server.id, server.url)));
      if (pending) {
        channels.set(server.id, pending);
        pending = undefined;
      }
      return respond();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      return fail(Object.values<string>(McpError).includes(message) ? message : McpError.Failed);
    } finally {
      await pending?.close();
    }
  }
  function close() {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    for (const id of [...channels.keys(), ...logins.keys()]) stop(id);
    profile.close();
  }
  const activeCount = () => list().filter(active).filter(authorized).length;
  return Object.assign(handle, { close, listTools, callTool, unlock, activeCount });
}
