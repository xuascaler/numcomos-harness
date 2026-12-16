import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, zipSync } from 'fflate';
import { expect, test, vi } from 'vitest';

import { DshMcpTransport } from '../../../src/shared/dshEngine/hostConstants';
import { Extension, ExtensionAction as Action } from '../contract';
import { extensions, previewSkill } from './extensions';

const server = {
  name: 'docs', enabled: false, transport: DshMcpTransport.StreamableHttp,
  url: 'https://docs.example/mcp', headers: { Authorization: 'secret' },
  marketplace: { version: '1.0.0', description: 'Document search' },
};
const tool = 'mcp__docs__search';
const content = '---\nname: summary\nversion: 1.2.0\n---\nSummarize the changes.';

test('skill preview accepts a single UTF-8 markdown file and rejects executable or malformed archives', () => {
  const files = { 'summary/SKILL.md': strToU8(content) };
  const preview = previewSkill(Buffer.from(zipSync(files)));
  expect(preview).toMatchObject({ name: 'summary', version: '1.2.0', content });
  expect(preview).toEqual(previewSkill(Buffer.from(content)));
  expect(() => previewSkill(Buffer.from(zipSync({ ...files, 'summary/run.sh': strToU8('code') })))).toThrow();
  expect(() => previewSkill(Buffer.from(zipSync({ '../SKILL.md': strToU8(content) })))).toThrow();
  expect(() => previewSkill(Buffer.from('a'.repeat(8193)))).toThrow();
  expect(() => previewSkill(Buffer.from([255]))).toThrow();
});

test('MCP approval only activates after successful sync and rolls back on failure', async () => {
  const sync = vi.fn(async (): Promise<Record<string, unknown>> => ({}));
  const market = extensions(':memory:', [server], [tool], sync);
  try {
    await market.start();
    const [item] = market.list();
    expect(JSON.stringify(item)).not.toMatch(/secret|docs.example/);
    const input = { ...item, action: Action.install, url: 'https://ignored.example', tools: ['other'] };
    expect(await market.change({ ...input, name: 'unknown' })).toBe(403);
    sync.mockResolvedValueOnce({ serverConnected: false });
    expect(await market.change(input)).toBe(502);
    expect(sync).toHaveBeenLastCalledWith([], undefined);
    expect(market.current.approved.size).toBe(0);
    const promise = market.change(input);
    expect(market.ready()).toBe(false);
    expect(await market.change(input)).toBe(409);
    expect(await promise).toBe(200);
    expect(sync).toHaveBeenLastCalledWith([expect.objectContaining({ url: server.url,
      toolFilter: { include: ['search'] }, enabled: true })], 'docs');
    expect([...market.current.approved]).toEqual([tool]);
    expect(await market.change(input)).toBe(409);
    for (const action of [Action.disable, Action.enable, Action.remove]) {
      expect(await market.change({ ...market.list()[0], action })).toBe(200);
      expect(market.current.approved.has(tool)).toBe(action === Action.enable);
    }
  } finally { market.close(); }
});

test('private Skills survive restarts and MCP permission changes require a new install', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'market-'));
  const create = (tools: string[]) => extensions(join(dir, 'db'), [server], tools, async () => ({}));
  let market = create([tool]);
  try {
    await market.start();
    expect(await market.change({ ...market.list()[0], action: Action.install })).toBe(200);
    const input = { action: Action.install, kind: Extension.skill, name: 'summary', content, version: '1.2.0', revision: '' };
    expect(await market.change(input)).toBe(200);
    expect(await market.change(input)).toBe(409);
    market.close();
    market = create([tool, 'mcp__docs__more']);
    await market.start();
    expect(market.current.skills[0].content).toBe(content);
    expect(market.current.approved.size).toBe(0);
    const [item, skill] = market.list();
    expect(item.outdated).toBe(true);
    expect(await market.change({ ...item, action: Action.enable })).toBe(409);
    expect(await market.change({ ...item, action: Action.install })).toBe(200);
    market.close();
    market = extensions(join(dir, 'db'), [server], [tool, 'mcp__docs__more'],
      async (_, name) => ({ serverConnected: !name }));
    await market.start();
    expect(market.list()[0]).toMatchObject({ installed: true, enabled: false });
    expect(market.current.approved.size).toBe(0);
    expect(await market.change({ ...skill, action: Action.remove })).toBe(200);
    expect(market.current.skills).toHaveLength(0);
  } finally { market.close(); rmSync(dir, { recursive: true }); }
});
