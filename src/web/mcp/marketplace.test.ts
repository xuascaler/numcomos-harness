import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { McpMarketplaceSource } from '../../shared/mcp/constants';
import { parseConnection } from './config';
import { McpError, WebMcpTransport } from './constants';
import { loadMcpMarketplace, parseMcpCatalog } from './marketplace';

const local = { name: 'Example', category: 'data-api', id: 'sample', transportType: WebMcpTransport.Stdio,
  command: 'example-only', defaultArgs: ['--test'] };

test('local MCP directory is a manual template, never a launch permission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-catalog-'));
  try {
    const file = join(dir, 'catalog.json');
    vi.stubEnv('LOBSTERAI_MCP_MARKETPLACE_FILE', file);
    writeFileSync(file, JSON.stringify({ servers: [{ ...local, env: { KEY: 'hidden' }, icon: 'https://example.invalid' }] }));
    const result = await loadMcpMarketplace(new AbortController().signal);
    expect(result.source).toBe(McpMarketplaceSource.LocalFile);
    expect(result.data.servers).toEqual([local]);
    expect(() => parseConnection({ ...result.data.servers[0], args: local.defaultArgs }, undefined)).toThrow(McpError.Confirmation);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog skips managed, invalid and disabled entries, retaining simple HTTP and SSE templates', () => {
  const remote = { name: 'Tools', category: 'data-api', url: 'https://example.invalid/mcp', transportType: WebMcpTransport.Http };
  const result = parseMcpCatalog({ featuredConnectors: [
    { ...remote, id: 'qichacha' }, { ...remote, id: 'bad', url: 'file:///test' },
    { ...remote, id: 'connector-feishu' }, { ...remote, id: 'disabled', enabled: false },
    { ...remote, id: 'http' }, { ...remote, id: 'sse', sortOrder: 1, transportType: WebMcpTransport.Sse },
    { ...local, command: 'hide\ncommand' },
  ] });
  expect(result.servers.map(entry => entry.id)).toEqual(['sse', 'http']);
});
