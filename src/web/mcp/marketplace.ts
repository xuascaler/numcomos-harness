import { resolve } from 'node:path';

import { z } from 'zod';

import { McpAuthMode } from '../../shared/mcp/auth';
import { isCliConnectorId } from '../../shared/mcp/cliConnector';
import { McpManagedProvider, McpMarketplaceSource, PUBLIC_MCP_MARKETPLACE_URL } from '../../shared/mcp/constants';
import { readCatalog } from '../agent/skillMarketplace';
import { McpError, WebMcpTransport } from './constants';
import { endpoint } from './transport';

const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
const line = z.string().trim().min(1).max(2048).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const keys = z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/)).max(64);
const category = z.object({ id, name_zh: line, name_en: line });
const listing = z.object({
  id, name: line.max(100), name_zh: line.optional(), category: id,
  description_zh: z.string().max(4096).optional(), description_en: z.string().max(4096).optional(),
  enabled: z.boolean().optional(), sortOrder: z.number().optional(),
  allowedTools: z.array(line.max(128)).max(256).optional(),
});
const entry = z.discriminatedUnion('transportType', [
  listing.extend({
    transportType: z.literal(WebMcpTransport.Stdio), command: line, defaultArgs: z.array(line).max(64).optional(),
    requiredEnvKeys: keys.optional(), optionalEnvKeys: keys.optional(),
  }),
  listing.extend({
    transportType: z.enum([WebMcpTransport.Http, WebMcpTransport.Sse]), url: line,
    auth: z.enum([McpAuthMode.OAuth, McpAuthMode.None]).optional(),
  }),
]);

// Catalogs are untrusted. Only forward fields the manual form can display.
// No remote icons, pre-populated credentials, auth templates or install hooks.
export function parseMcpCatalog(value: unknown) {
  const raw = z.object({
    categories: z.array(z.unknown()).max(256).default([]),
    featuredConnectors: z.array(z.unknown()).max(2000).optional(),
    servers: z.array(z.unknown()).max(2000).optional(),
  }).parse(value);
  const source = raw.featuredConnectors ?? raw.servers;
  if (!source) throw new Error(McpError.Invalid);
  const categories = raw.categories.flatMap(item => {
    const parsed = category.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  const servers: z.infer<typeof entry>[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    const result = entry.safeParse(item);
    if (!result.success) continue;
    const server = result.data;
    if (server.enabled === false || seen.has(server.id) || isCliConnectorId(server.id)
      || Object.values<string>(McpManagedProvider).includes(server.id)) continue;
    if (server.transportType !== WebMcpTransport.Stdio) {
      if (server.url.includes('$' + '{')) continue;
      try { server.url = endpoint(server.url); } catch { continue; }
    }
    servers.push(server);
    seen.add(server.id);
  }
  servers.sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));
  return { servers, categories };
}

export async function loadMcpMarketplace(signal: AbortSignal) {
  const local = process.env.LOBSTERAI_MCP_MARKETPLACE_FILE?.trim();
  const raw = await readCatalog(local ? resolve(local) : PUBLIC_MCP_MARKETPLACE_URL, signal);
  return {
    success: true, data: parseMcpCatalog(raw),
    source: local ? McpMarketplaceSource.LocalFile : McpMarketplaceSource.Remote,
  };
}
