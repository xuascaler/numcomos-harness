import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import type { DshHostManager, DshWorkspaceSessionRef } from '../../main/libs/dsh/dshHostManager';
import { CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { DSH_SESSION_ID_PREFIX, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { DshView } from '../../shared/localWeb/constants';
import type { ImSessionChange } from '../im/sessions';
import type { SessionStore } from './store';

type Host = Pick<DshHostManager, 'getAuthenticatedWebUrl' | 'isReady'>;
const LAUNCH_TTL = 30_000;
const MAX_TICKETS = 16;
const MAX_CHANGES = 200;

// Never expose the process token to application JS, persistent links, or storage.
// Only the native DSH server handles browser login and sets its own cookie.
export class DshViewTickets {
  private readonly pending = new Map<string, { host: Host; target: string; expires: number; origin: string; session?: string }>();

  issue(host: Host, origin: string, session?: string) {
    const target = host.getAuthenticatedWebUrl();
    if (!target || !host.isReady()) throw new Error('DSH unavailable');
    const url = new URL(target);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.port === new URL(origin).port
      || url.username || url.password || url.pathname !== '/' || !url.searchParams.get('token')) {
      throw new Error('Invalid DSH launch URL');
    }
    const now = Date.now();
    for (const [key, item] of this.pending) if (item.expires <= now) this.pending.delete(key);
    if (this.pending.size >= MAX_TICKETS) this.pending.delete(this.pending.keys().next().value!);
    const path = DshView.TicketPrefix + randomUUID();
    this.pending.set(path, { host, target, expires: now + LAUNCH_TTL, origin, session });
    return { path };
  }

  consume(url: URL, session?: string) {
    const ticket = this.pending.get(url.pathname);
    if (!ticket || ticket.session !== session || ticket.origin !== url.origin || url.search) return;
    this.pending.delete(url.pathname);
    if (ticket.expires > Date.now() && ticket.host.isReady() && ticket.host.getAuthenticatedWebUrl() === ticket.target) {
      return ticket.target;
    }
  }

  clear() { this.pending.clear(); }
}

// Match the desktop workspace snapshot while retaining the web directory policy.
// An unconfigured specialist inherits a parent's cwd for delegation only.
export function workspaceSnapshot(store: SessionStore, directories: Set<string>) {
  const { listAgents, agentId, workingDirectoryFor, resolveCwd } = store.options;
  const enabled = new Set(listAgents?.().filter(agent => agent.enabled).map(agent => agent.id) ?? [agentId]);
  for (const id of enabled) {
    try { directories.add(workingDirectoryFor?.(id) ?? store.root); }
    catch { enabled.delete(id); }
  }
  const rows = store.db.prepare(`
    SELECT nativeId, cwd, updatedAt, agentId FROM sessions
    WHERE nativeId LIKE ? AND scheduled = 0 AND imPlatform IS NULL AND cwd IS NOT NULL
    ORDER BY updatedAt DESC`).all(DSH_SESSION_ID_PREFIX + '%') as Array<{
      nativeId: string; cwd: string; updatedAt: number; agentId: string;
    }>;
  const available = new Map<string, string | null>();
  const refs: DshWorkspaceSessionRef[] = [];
  for (const row of rows) {
    if (!enabled.has(row.agentId) || !isAbsolute(row.cwd)) continue;
    const sessionId = row.nativeId.slice(DSH_SESSION_ID_PREFIX.length).trim();
    if (!sessionId) continue;
    if (!available.has(row.cwd)) {
      try { available.set(row.cwd, resolveCwd?.(row.cwd) ?? row.cwd); }
      catch { available.set(row.cwd, null); }
    }
    const cwd = available.get(row.cwd);
    if (cwd) {
      directories.add(cwd);
      refs.push({ sessionId, cwd, updatedAt: row.updatedAt });
    }
  }
  return refs;
}

/** A bounded change index, never a second copy of the transcript. */
export class DshSessionChanges {
  private readonly recent = new Map<string, ImSessionChange>();

  publish(store: SessionStore, agentId: string, id: string) {
    const previous = this.recent.get(id);
    this.recent.delete(id);
    const row = store.db.prepare('SELECT updatedAt,status,permissionPreset,modelOverride FROM sessions WHERE id=? AND agentId=?')
      .get(id, agentId) as Pick<NonNullable<ReturnType<SessionStore['row']>>, 'updatedAt' | 'status' | 'permissionPreset' | 'modelOverride'> | undefined;
    if (!row) return;
    this.recent.set(id, { id, agentId, running: row.status === Status.Running, modelOverride: row.modelOverride,
      updatedAt: Math.max(row.updatedAt, Date.now(), (previous?.updatedAt ?? 0) + 1),
      permissionPreset: parseDshPermissionPreset(row.permissionPreset) });
    if (this.recent.size > MAX_CHANGES) this.recent.delete(this.recent.keys().next().value!);
  }

  list() { return [...this.recent.values()]; }
}
