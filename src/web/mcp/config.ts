import { normalizeMcpToolDiscoveryRequest } from '../../main/mcp/mcpToolDiscovery';
import { McpAuthMode, normalizeMcpAuthMode } from '../../shared/mcp/auth';
import { type McpToolFilter, normalizeMcpToolFilter } from '../../shared/mcp/toolFilter';
import { launchSummary, MCP_MASK, McpError, WebMcpTransport } from './constants';
import { type Connection, type Credentials, credentials, endpoint, type Tool } from './transport';

export interface Server extends Connection {
  id: string;
  name: string;
  description: string;
  isBuiltIn: boolean;
  enabled: boolean;
  auth?: McpAuthMode;
  env?: Credentials;
  headers?: Credentials;
  toolFilter?: McpToolFilter;
  tools: Tool[];
  revision: string;
  createdAt: number;
  updatedAt: number;
}

function masked(values: Credentials) {
  return Object.fromEntries(Object.keys(values).map(key => [key, MCP_MASK]));
}

export function parseConnection(
  input: Record<string, unknown>, confirmation: unknown, previous?: Server, secrets?: Credentials,
) {
  if (input.isBuiltIn || input.registryId || input.tokenValues || (input.auth && !Object.values<unknown>(McpAuthMode).includes(input.auth))) {
    throw new Error(McpError.Unsupported);
  }
  const request = normalizeMcpToolDiscoveryRequest(input);
  if (typeof request === 'string') throw new Error(McpError.Invalid);
  const { transportType, args, command } = request;
  if (transportType === WebMcpTransport.Stdio) {
    if (!command || command.includes('\0') || command.length > 4096 || !args || args.length > 512
      || args.some(arg => arg.includes('\0') || arg.length > 32_768) || input.url || input.headers || input.auth
      || (input.args && (!Array.isArray(input.args) || input.args.length !== args.length))) {
      throw new Error(McpError.Invalid);
    }
    if (confirmation !== launchSummary(request)) throw new Error(McpError.Confirmation);
    const same = previous?.command === command && JSON.stringify(previous?.args) === JSON.stringify(args);
    const values = credentials(input.env, same ? secrets : undefined, true);
    return { fields: { transportType, command, args, env: masked(values) }, values };
  }
  if (input.command || input.args || input.env) throw new Error(McpError.Invalid);
  const url = endpoint(input.url);
  const auth = normalizeMcpAuthMode(input.auth);
  const same = previous?.url === url && previous.transportType === transportType && previous.auth === auth;
  const values = credentials(input.headers, same ? secrets : undefined);
  if (auth && values.authorization) throw new Error(McpError.Invalid);
  return { fields: { url, transportType, auth, headers: masked(values) }, values };
}

export function filterRules(value: unknown) {
  const filter = normalizeMcpToolFilter(value as McpToolFilter);
  const patterns = [...filter?.include ?? [], ...filter?.exclude ?? []];
  if (patterns.length > 256 || patterns.some(pattern => pattern.length > 128)) throw new Error(McpError.Invalid);
  return filter;
}
