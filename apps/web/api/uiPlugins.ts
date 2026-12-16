import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';

import type postgres from 'postgres';

import { PluginAction, PluginQuery, revisionKey, validPluginId } from '../uiPlugins';
import { audit, input, Invalid } from './center';
import { clearEndedReports } from './pluginHealth';
import { audienceMember, change, history, type Registry, view } from './pluginReleases';

type Reply = (status: number, value?: object) => void;

function since(query: URLSearchParams, canManage: boolean) {
  const key = query.get('since');
  const revision = Number(key?.split('.')[0]);
  return Number.isSafeInteger(revision) && revision >= 0 && revision <= 2147483647
    && key === revisionKey({ revision, canManage }) ? revision : -1;
}

function sendHistory(row: Registry, id: string, reply: Reply) {
  if (!validPluginId(id)) return reply(400);
  const result = history(row, id);
  return result ? reply(200, result) : reply(404);
}

export function localPlugins(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_plugins(
    id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL);
    INSERT OR IGNORE INTO ui_plugins VALUES(1,0,'[]')`);
  const read = () => db.prepare('SELECT revision,payload FROM ui_plugins WHERE id=1').get() as Registry;
  return {
    get(url: string, reply: Reply) {
      const query = new URL(url, 'http://localhost').searchParams;
      if (query.has(PluginQuery.audience)) return reply(403);
      const id = query.get(PluginQuery.history);
      if (id !== null) return sendHistory(read(), id, reply);
      const row = db.prepare('SELECT revision,payload FROM ui_plugins WHERE id=1 AND revision<>?')
        .get(since(query, true)) as Registry | undefined;
      return row ? reply(200, view(row, true)) : reply(204);
    },
    update(data: Record<string, unknown>) {
      const result = change(read(), data);
      if (result.status !== 200) return { status: result.status, snapshot: undefined };
      db.prepare('UPDATE ui_plugins SET revision=?,payload=? WHERE id=1')
        .run(result.row.revision, result.row.payload);
      return { status: result.status, snapshot: view(result.row, true) };
    },
  };
}

export async function provisionPlugins(tx: postgres.TransactionSql) {
  await tx`CREATE TABLE IF NOT EXISTS lobster_ui_plugins(
    id integer PRIMARY KEY, revision integer NOT NULL, payload text NOT NULL)`;
  await tx`INSERT INTO lobster_ui_plugins VALUES(1,0,'[]') ON CONFLICT DO NOTHING`;
}

export async function sharedPlugins(sql: postgres.Sql, req: IncomingMessage, actor: string, admin: boolean,
  owners: string[], authorize: (tx: postgres.TransactionSql) => Promise<boolean>, reply: Reply) {
  if (req.method === 'GET') {
    const query = new URL(req.url!, 'http://localhost').searchParams;
    if (query.has(PluginQuery.history) || query.has(PluginQuery.audience)) {
      if (!admin) return reply(403);
      const id = query.get(PluginQuery.history);
      if (id !== null) {
        const [row] = await sql<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins WHERE id=1`;
        return sendHistory(row, id, reply);
      }
      const plugin = query.get(PluginQuery.audience);
      if (!validPluginId(plugin)) return reply(400);
      const accounts = await sql`SELECT owner,label FROM lobster_accounts
        WHERE enabled AND owner IN ${sql(owners)} ORDER BY owner`;
      return reply(200, accounts.map(a => audienceMember(plugin, a.owner, a.label)));
    }
    const [row] = await sql<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins
      WHERE id=1 AND revision<>${since(query, admin)}`;
    return row ? reply(200, view(row, admin, actor)) : reply(204);
  }
  if (req.method !== 'POST') return reply(405);
  if (!admin) return reply(403);
  try {
    const data = await input(req);
    const result = await sql.begin(async tx => {
      if (!await authorize(tx)) return { status: 403 } as const;
      const [row] = await tx<Registry[]>`SELECT revision,payload FROM lobster_ui_plugins WHERE id=1 FOR UPDATE`;
      const accounts = data.action === PluginAction.stage || data.action === PluginAction.audience
        ? await tx`SELECT owner FROM lobster_accounts WHERE enabled AND owner IN ${tx(owners)} FOR SHARE` : [];
      const next = change(row, data, actor, new Set<string>(accounts.map(a => a.owner)));
      if (next.status === 200) {
        await tx`UPDATE lobster_ui_plugins SET revision=${next.row.revision},payload=${next.row.payload} WHERE id=1`;
        await clearEndedReports(tx, next.row);
        await audit(tx, actor, next.action, next.target);
      }
      return next;
    });
    if (result.status !== 200) return reply(result.status);
    return reply(200, view(result.row, true, actor));
  } catch (error) {
    if (error instanceof Invalid || error instanceof SyntaxError) return reply(400);
    throw error;
  }
}
