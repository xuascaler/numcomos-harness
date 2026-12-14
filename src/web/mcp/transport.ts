import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import { McpToolDiscoveryTimeoutMs } from '../../main/mcp/mcpToolDiscovery';
import { McpUrlProtocol } from '../../shared/mcp/url';
import { MCP_MASK, McpError, WebMcpTransport } from './constants';

export type Credentials = Record<string, string>;
const local = new Set(['127.0.0.1', '[::1]', 'localhost']);
const allowedHeaders = new Set(['authorization', 'x-api-key', 'x-auth-token']);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TOOLS = 128;

export function endpoint(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2048 || /[?#\s\\]/.test(input)) throw new Error(McpError.Invalid);
  const url = new URL(input);
  if (url.username || url.password || (url.protocol !== McpUrlProtocol.Https
    && !(url.protocol === McpUrlProtocol.Http && local.has(url.hostname)))) throw new Error(McpError.Invalid);
  return url.href;
}

export function credentials(input: unknown, previous?: Credentials, env = false): Credentials {
  if (!input) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(McpError.Invalid);
  const entries = Object.entries(input);
  if (entries.length > 128) throw new Error(McpError.Invalid);
  const headers: Credentials = Object.create(null);
  for (const [raw, value] of entries) {
    const name = env ? raw : raw.toLowerCase();
    const valid = env ? /^[A-Za-z_][a-zA-Z0-9_]{0,127}$/.test(name) : allowedHeaders.has(name);
    if (!valid || name in headers || typeof value !== 'string') throw new Error(McpError.Invalid);
    const next = value === MCP_MASK ? previous?.[name] : value;
    if (!next || (env ? next.includes('\0') || next.length > 32_768 : !/^[\x20-\x7e]{1,4096}$/.test(next) || !next.trim())) {
      throw new Error(McpError.Credentials);
    }
    headers[name] = next;
  }
  return headers;
}

function redact(value: string, secrets: Credentials) {
  for (const secret of Object.values(secrets)) {
    for (const token of [secret, secret.replace(/^(Bearer|Basic)\s+/i, '')]) {
      if (token) value = value.split(token).join(MCP_MASK);
    }
  }
  return value;
}

function networkTransport(address: string, sse: boolean, headers: Credentials, deadline: AbortSignal) {
  const url = new URL(endpoint(address));
  // Legacy SSE uses a second, server-provided POST endpoint on the same origin.
  const send: FetchLike = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.origin !== url.origin || target.username || target.password || target.hash
      || (target.href !== url.href && !(sse && init?.method === 'POST'))) throw new Error(McpError.Invalid);
    const outgoing = new Headers(init?.headers);
    for (const [key, value] of Object.entries(headers)) outgoing.set(key, value);
    const response = await fetch(target, {
      ...init, headers: outgoing, credentials: 'omit', redirect: 'error',
      signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
    });
    if (!response.body) return response;
    let total = 0;
    const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > MAX_BYTES) throw new Error(McpError.Failed);
        controller.enqueue(chunk);
      },
    }));
    return new Response(limited, { status: response.status, headers: response.headers });
  };
  return sse
    ? new SSEClientTransport(url, { fetch: send })
    : new StreamableHTTPClientTransport(url, { fetch: send });
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

async function discover(client: Client, secrets: Credentials, signal: AbortSignal) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (++pages > 10) throw new Error(McpError.Failed);
    const page = await client.listTools({ cursor }, { signal });
    for (const tool of page.tools) {
      if (tools.length >= MAX_TOOLS || !/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name)) throw new Error(McpError.Failed);
      const schema = JSON.stringify(tool.inputSchema);
      if (schema.length > 32_768 || redact(schema, secrets) !== schema || redact(tool.name, secrets) !== tool.name) {
        throw new Error(McpError.Failed);
      }
      tools.push({ name: tool.name, description: redact(tool.description ?? '', secrets).slice(0, 2048), inputSchema: tool.inputSchema });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

export interface Connection {
  transportType: WebMcpTransport;
  url?: string;
  command?: string;
  args?: string[];
}

export type Channel = ReturnType<typeof createChannel>;

function createChannel(transport: Transport, secrets: Credentials) {
  const client = new Client({ name: 'lobsterai-local-web', version: '1.0' });
  let closed = false;
  client.onclose = () => { closed = true; };
  return {
    get closed() { return closed; },
    close() {
      closed = true;
      return client.close().catch((): void => undefined);
    },
    connect: (signal: AbortSignal) => client.connect(transport, { signal }),
    discover: (signal: AbortSignal) => discover(client, secrets, signal),
    async invoke(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      if (closed) throw new Error(McpError.Changed);
      const result = await client.callTool({ name, arguments: args }, undefined, { signal });
      if (result.isError) throw new Error(McpError.Failed);
      const text = Array.isArray(result.content)
        ? result.content.map(item => typeof item.text === 'string' ? item.text : '').filter(Boolean).join('\n') : '';
      return redact(text || JSON.stringify(result.structuredContent ?? null), secrets).slice(0, 64_000);
    },
  };
}

export async function remote<T>(
  connection: Connection, headers: Credentials, signal: AbortSignal, action: (channel: Channel, deadline: AbortSignal) => Promise<T>,
) {
  if (!connection.url || connection.transportType === WebMcpTransport.Stdio) throw new Error(McpError.Invalid);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(McpToolDiscoveryTimeoutMs.Remote)]);
  const channel = createChannel(networkTransport(connection.url, connection.transportType === WebMcpTransport.Sse, headers, deadline), headers);
  try {
    await channel.connect(deadline);
    return await action(channel, deadline);
  } finally {
    await channel.close();
  }
}

// Only confirmed form actions and encrypted restores launch a process. Calls reuse
// the already connected client, never starting a process on demand.
export async function openLocal(connection: Connection, env: Credentials, cwd: string, home: string, signal: AbortSignal) {
  if (!connection.command || connection.transportType !== WebMcpTransport.Stdio) throw new Error(McpError.Invalid);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(McpToolDiscoveryTimeoutMs.Stdio)]);
  deadline.throwIfAborted();
  // The SDK uses shell:false and inherits a short OS allowlist, not process.env.
  const channel = createChannel(new StdioClientTransport({
    command: connection.command, args: connection.args, cwd, stderr: 'ignore', maxBufferSize: MAX_BYTES,
    env: { HOME: home, USERPROFILE: home, ...env },
  }), env);
  try {
    await channel.connect(deadline);
    const tools = await channel.discover(deadline);
    return { channel, tools };
  } catch {
    await channel.close();
    throw new Error(McpError.Failed);
  }
}
