import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { unzipSync } from 'fflate';

import type { DshHostMcpServerSpec } from '../../../src/main/libs/dsh/dshHostManager';
import { readOfficeZip } from '../../../src/main/office/core/officeZip';
import { DshMcpTransport } from '../../../src/shared/dshEngine/hostConstants';
import { Extension, ExtensionAction as Action, type ExtensionItem } from '../contract';

type Server = DshHostMcpServerSpec & { marketplace?: { version: string; description: string } };
type Pin = { kind: ExtensionItem['kind']; name: string; version: string; content: string; digest: string; enabled: number };
type Sync = (servers: DshHostMcpServerSpec[], waitForServerName?: string) => Promise<Record<string, unknown>>;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const slugPattern = /^[a-z][a-z0-9-]{0,47}$/;

export function previewSkill(data: Buffer) {
  try {
    let bytes: Uint8Array = data;
    if (data[0] === 80 && data[1] === 75) {
      const { names } = readOfficeZip(data, {
        maxFileBytes: 65536, maxExpandedBytes: 32768, maxPartBytes: 32768, maxParts: 2,
      });
      const files = names.filter(n => !n.endsWith('/'));
      if (files.length !== 1 || !/^(?:[a-z0-9_-]+\/)?SKILL\.md$/i.test(files[0])) throw new SyntaxError();
      bytes = unzipSync(data)[files[0]];
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (content.includes('\0') || !content.trim() || content.length > 8192) throw new SyntaxError();
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1] ?? '';
    const name = /^name:[ \t]*([a-z][a-z0-9-]{0,47})\s*$/m.exec(header)?.[1];
    const version = /^version:[ \t]*(\d{1,6}\.\d{1,6}\.\d{1,6})\s*$/m.exec(header)?.[1];
    return { name, version, content, digest: hash(content) };
  } catch { throw new SyntaxError('Invalid skill'); }
}

export function extensions(database: string, servers: Server[], allowed: string[], sync: Sync) {
  const catalog = new Map<string, { server: DshHostMcpServerSpec; version: string; description: string; tools: string[]; digest: string }>();
  const fixed: DshHostMcpServerSpec[] = [];
  const names = new Set<string>();
  for (const { marketplace, ...server } of servers) {
    const { name, transport } = server;
    if (!name || names.has(name) || !Object.values(DshMcpTransport).includes(transport)) throw new Error('Invalid MCP_SERVERS');
    names.add(name);
    if (marketplace === undefined) { fixed.push(server); continue; }
    const prefix = 'mcp__' + name + '__';
    const tools = [...new Set(allowed.filter(t => t.startsWith(prefix)).map(t => t.slice(prefix.length)))].sort();
    if (!marketplace || server.enabled !== false || !slugPattern.test(name) || server.toolFilter ||
        typeof marketplace.version !== 'string' || !versionPattern.test(marketplace.version) || typeof marketplace.description !== 'string' ||
        marketplace.description.length > 512 || !tools.length || tools.some(t => !/^[a-zA-Z0-9_-]+$/.test(t) || prefix.length + t.length > 64)) {
      throw new Error('Invalid MCP marketplace entry');
    }
    const { version, description } = marketplace;
    const digest = hash(JSON.stringify([version, tools, server]));
    catalog.set(name, { version, description, digest, tools, server: { ...server, enabled: true, toolFilter: { include: tools } } });
  }
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE IF NOT EXISTS pins(kind TEXT, name TEXT, version TEXT, content TEXT, digest TEXT,
    enabled INTEGER NOT NULL, PRIMARY KEY(kind,name))`);
  const pins = () => db.prepare('SELECT * FROM pins ORDER BY kind,name').all() as Pin[];
  const profile = (rows: Pin[]) => {
    const active = rows.filter(p => p.enabled && p.kind === Extension.mcp && catalog.get(p.name)?.digest === p.digest);
    const services = [...fixed, ...active.map(p => catalog.get(p.name)!.server)];
    const approved = new Set(allowed.filter(t => services.some(s => s.enabled !== false && t.startsWith('mcp__' + s.name + '__'))));
    const skills = rows.filter(p => p.enabled && p.kind === Extension.skill);
    return { services, approved, skills, active };
  };
  let current = profile(pins());
  let changing = false;
  let healthy = true;
  async function apply(next: typeof current, added?: string) {
    const waitFor = added && catalog.get(added)?.server.transport !== DshMcpTransport.Sse ? added : undefined;
    const result = await sync(next.services, waitFor);
    if (result.deferred || result.serverConnected === false || (next.services.length && result.available === false) ||
      (Array.isArray(result.errors) && result.errors.length)) throw new Error('MCP sync failed');
  }
  function list(): ExtensionItem[] {
    const rows = pins();
    const items: ExtensionItem[] = [];
    for (const s of fixed) {
      if (s.enabled !== false) items.push({ kind: Extension.mcp, name: s.name, transport: s.transport, version: '',
        fixed: true, description: '', enabled: true, installed: true, revision: '',
        tools: [...current.approved].filter(t => t.startsWith('mcp__' + s.name + '__')) });
    }
    for (const [name, entry] of catalog) {
      const pin = rows.find(p => p.kind === Extension.mcp && p.name === name);
      items.push({ kind: Extension.mcp, name, version: entry.version, description: entry.description,
        transport: entry.server.transport, tools: entry.tools, installed: !!pin, enabled: current.active.some(p => p.name === name),
        outdated: !!pin && entry.digest !== pin.digest, revision: hash(JSON.stringify([entry.digest, pin])) });
    }
    for (const p of rows.filter(p => p.kind === Extension.skill)) {
      items.push({ kind: Extension.skill, name: p.name, version: p.version, content: p.content, description: '',
        installed: true, enabled: !!p.enabled, revision: hash(JSON.stringify(p)) });
    }
    return items;
  }
  async function change(input: Record<string, unknown>) {
    if (changing) return 409;
    const { kind, name, action, revision } = input;
    if ((kind !== Extension.mcp && kind !== Extension.skill) || typeof name !== 'string' || !slugPattern.test(name)) return 400;
    const item = list().find(i => i.kind === kind && i.name === name);
    if (item?.fixed || (!item && kind === Extension.mcp)) return 403;
    if (revision !== (item?.revision ?? '')) return 409;
    const rows = pins();
    const previous = rows.find(p => p.kind === kind && p.name === name);
    const next = rows.filter(p => p !== previous);
    let pin: Pin | undefined;
    if (action === Action.install) {
      const entry = catalog.get(name);
      if (kind === Extension.mcp && entry) {
        pin = { kind, name, version: entry.version, content: '', digest: entry.digest, enabled: 1 };
      } else {
        const { version, content } = input;
        if (typeof version !== 'string' || !versionPattern.test(version) || typeof content !== 'string' ||
          !content.trim() || content.includes('\0') || content.length > 8192) return 400;
        if (previous?.version === version && previous.digest !== hash(content)) return 409;
        pin = { kind, name, version, content, digest: hash(content), enabled: 1 };
      }
    } else if (!previous) return 400;
    else if (action === Action.enable || action === Action.disable) {
      if (item?.outdated) return 409;
      pin = { ...previous, enabled: Number(action === Action.enable) };
    } else if (action !== Action.remove) return 400;
    if (pin) next.push(pin);
    const personal = next.filter(p => p.kind === Extension.skill);
    if (personal.length > 16 || personal.reduce((n,p) => n + p.content.length, 0) > 32768) return 400;
    next.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const target = profile(next);
    changing = true;
    try {
      if (kind === Extension.mcp) await apply(target, pin?.enabled ? name : undefined);
      if (pin) db.prepare('INSERT OR REPLACE INTO pins VALUES(?,?,?,?,?,?)')
        .run(kind,name,pin.version,pin.content,pin.digest,pin.enabled);
      else db.prepare('DELETE FROM pins WHERE kind=? AND name=?').run(kind,name);
      current = target;
      return 200;
    } catch {
      if (kind === Extension.mcp) {
        try { await apply(current); } catch { healthy = false; }
      }
      return 502;
    } finally { changing = false; }
  }
  return {
    list, change, close: () => db.close(), ready: () => healthy && !changing,
    get current() { return current; },
    async start() {
      for (const p of pins()) {
        if (p.kind === Extension.mcp && !catalog.has(p.name)) db.prepare('DELETE FROM pins WHERE kind=? AND name=?').run(p.kind,p.name);
      }
      // Restore one optional service at a time so one unavailable endpoint cannot disable other installations.
      const restore = current.active;
      const restored = pins().filter(p => p.kind === Extension.skill);
      current = profile(restored);
      await apply(current);
      for (const entry of restore) {
        const next = profile([...restored, entry]);
        try {
          await apply(next, entry.name);
          current = next;
          restored.push(entry);
        } catch {
          await apply(current);
          db.prepare('UPDATE pins SET enabled=0 WHERE kind=? AND name=?').run(Extension.mcp, entry.name);
          console.warn('[Extensions] Disabled unavailable MCP server', entry.name);
        }
      }
    },
  };
}
