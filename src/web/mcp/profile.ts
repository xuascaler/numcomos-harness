import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { McpOAuthStoragePort } from '../../main/mcp/mcpOAuthManager';
import type { WebSecretProtection } from '../agent/modelVault';
import type { Server } from './config';
import { McpError } from './constants';
import type { Credentials } from './transport';

export interface McpRecord {
  server: Server;
  values?: Credentials;
  cwd?: string;
  oauth?: Record<string, string>;
}

/** One profile per service. Unprotected profiles retain only masked connection
 * metadata. A protected record also binds the command, cwd and URL to its
 * credentials so changing a database row cannot redirect a saved login. */
export function createMcpProfile(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'mcp.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, config TEXT NOT NULL)');
  const save = db.prepare('INSERT OR REPLACE INTO servers(id,config) VALUES (?,?)');
  const remove = db.prepare('DELETE FROM servers WHERE id=?');
  const records = new Map<string, McpRecord>();
  const encrypted = new Map<string, Buffer>();
  let protection: WebSecretProtection | undefined;
  for (const row of db.prepare('SELECT id,config FROM servers ORDER BY rowid').all()) {
    const id = String(row.id);
    if (row.config instanceof Uint8Array) encrypted.set(id, Buffer.from(row.config));
    else records.set(id, { server: JSON.parse(String(row.config)) });
  }

  const persist = (record: McpRecord, cipher?: WebSecretProtection) => {
    const { server } = record;
    save.run(server.id, cipher
      ? cipher.seal('mcp/' + server.id, JSON.stringify(record))
      : JSON.stringify(server));
  };

  function write(record: McpRecord) {
    persist(record, protection);
    records.set(record.server.id, record);
  }

  function unlock(cipher: WebSecretProtection) {
    if (cipher === protection) return [];
    const restored: McpRecord[] = [];
    for (const [id, data] of encrypted) {
      const record: McpRecord = JSON.parse(cipher.open('mcp/' + id, data));
      if (record.server.id !== id) throw new Error(McpError.Invalid);
      restored.push(record);
    }
    // On the first opt-in, seal any active records still held in memory.
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of records.values()) persist(item, cipher);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    protection = cipher;
    for (const record of restored) records.set(record.server.id, record);
    encrypted.clear();
    return restored;
  }

  function storage(id: string, url: string): McpOAuthStoragePort {
    const current = () => {
      const record = records.get(id);
      return record?.server.auth && record.server.url === url ? record : undefined;
    };
    return {
      get: key => current()?.oauth?.[key] ?? null,
      set(key, value) {
        const previous = current();
        if (previous) write({ ...previous, oauth: { ...previous.oauth, [key]: value } });
      },
      delete(key) {
        const previous = current();
        if (!previous?.oauth) return;
        const oauth = { ...previous.oauth };
        delete oauth[key];
        write({ ...previous, oauth });
      },
    };
  }

  return {
    write, unlock, storage,
    get locked() { return encrypted.size > 0; },
    get: (id: string) => records.get(id),
    list: () => Array.from(records.values(), entry => entry.server),
    remove(id: string) { remove.run(id); records.delete(id); },
    close() { records.clear(); db.close(); },
  };
}
