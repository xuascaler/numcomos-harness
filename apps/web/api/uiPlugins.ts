import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';

import type postgres from 'postgres';

import { newer, type Plugin, PluginAction, pluginLimit, revisionKey, type Snapshot, validManifest } from '../uiPlugins';
import { audit, input, Invalid } from './center';

type Registry = { revision: number; payload: string };
type Reply = (status: number, value?: object) => void;
type Result = { status: number; snapshot?: Snapshot; action?: string; target?: string };

function view(row: Registry, canManage: boolean): Snapshot {
  const items: Plugin[] = JSON.parse(row.payload);
  return {
    revision: row.revision, canManage,
    items: canManage ? items : items.filter(p => p.enabled).map(({ manifest }) => ({ enabled: true, manifest })),
  };
}

function since(url: string, canManage: boolean) {
  const key = new URL(url, 'http://localhost').searchParams.get('since');
  const revision = Number(key?.split('.')[0]);
  return Number.isSafeInteger(revision) && revision >= 0 && revision <= 2147483647
    && key === revisionKey({ revision, canManage }) ? revision : -1;
}

function change(row: Registry, data: Record<string, unknown>): Result {
  if (!data || !Number.isSafeInteger(data.revision)) return { status: 400 };
  if (data.revision !== row.revision) return { status: 409 };
  const { action, manifest } = data;
  const { items } = view(row, true);
  let target;
  if (action === PluginAction.publish) {
    if (!validManifest(manifest)) return { status: 400 };
    const index = items.findIndex(p => p.manifest.id === manifest.id);
    const current = items[index];
    if (current) {
      if (!newer(manifest.version, current.manifest.version)) return { status: 409 };
      items[index] = { manifest, enabled: current.enabled, previous: current.manifest };
    } else {
      if (items.length >= pluginLimit) return { status: 409 };
      items.push({ manifest, enabled: true });
    }
    target = manifest;
  } else {
    if (typeof data.id !== 'string') return { status: 400 };
    const index = items.findIndex(p => p.manifest.id === data.id);
    const current = items[index];
    if (!current) return { status: 409 };
    switch (action) {
      case PluginAction.enable:
      case PluginAction.disable:
        current.enabled = action === PluginAction.enable;
        break;
      case PluginAction.rollback:
        if (!current.previous) return { status: 409 };
        current.manifest = current.previous;
        delete current.previous;
        break;
      case PluginAction.remove:
        items.splice(index, 1);
        break;
      default: return { status: 400 };
    }
    target = current.manifest;
  }
  return { status: 200, action: 'ui-plugin.' + action, target: target.id + '@' + target.version,
    snapshot: { items, canManage: true, revision: row.revision + 1 } };
}

export function localPlugins(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_plugins(
    id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL);
    INSERT OR IGNORE INTO ui_plugins VALUES(1,0,'[]')`);
  return {
    get(url: string, reply: Reply) {
      const row = db.prepare('SELECT revision,payload FROM ui_plugins WHERE id=1 AND revision<>?')
        .get(since(url, true)) as Registry | undefined;
      return row ? reply(200, view(row, true)) : reply(204);
    },
    update(data: Record<string, unknown>) {
      const row = db.prepare('SELECT revision,payload FROM ui_plugins WHERE id=1').get() as Registry;
      const result = change(row, data);
      if (result.snapshot) db.prepare('UPDATE ui_plugins SET revision=?,payload=? WHERE id=1')
        .run(result.snapshot.revision, JSON.stringify(result.snapshot.items));
      return result;
    },
  };
}

export async function provisionPlugins(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_ui_plugins(
    id integer PRIMARY KEY, revision integer NOT NULL, payload text NOT NULL)`;
  await tx`INSERT INTO lobster_ui_plugins VALUES(1,0,'[]') ON CONFLICT DO NOTHING`;
}

export async function sharedPlugins(sql: postgres.Sql, req: IncomingMessage, actor: string, admin: boolean,
  authorize: (tx: postgres.TransactionSql) => Promise<boolean>, reply: Reply) {
  if (req.method === 'GET') {
    const [row] = await sql<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins
      WHERE id=1 AND revision<>${since(req.url!, admin)}`;
    return row ? reply(200, view(row, admin)) : reply(204);
  }
  if (req.method !== 'POST') return reply(405);
  if (!admin) return reply(403);
  try {
    const data = await input(req);
    const result: Result = await sql.begin(async tx => {
      if (!await authorize(tx)) return { status: 403 };
      const [row] = await tx<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins WHERE id=1 FOR UPDATE`;
      const next = change(row, data);
      if (next.snapshot) {
        await tx`UPDATE lobster_ui_plugins SET revision=${next.snapshot.revision},
          payload=${JSON.stringify(next.snapshot.items)} WHERE id=1`;
        await audit(tx, actor, next.action!, next.target!);
      }
      return next;
    });
    return reply(result.status, result.snapshot);
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}
