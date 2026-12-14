import { OfficePackageException } from '../../main/office/core/officeZip';
import { AgentId } from '../../shared/agent/constants';
import {
  OfficeFileError, type OfficeFileSnapshot, type OfficeOpenResult, type OfficePackageInfo, type OfficeResult,
} from '../../shared/office/core/officeFile';
import { AGENT_HEADER } from '../workspaces/constants';
import { OFFICE_HEARTBEAT_MS, OfficeRoute } from './constants';
import type { OnlineEditors } from './online';
import { createWorkspace } from './workspace';

const Method = { Get: 'GET', Post: 'POST' } as const;
const routes = new Set<string>(Object.values(OfficeRoute));
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const statusByError: Record<OfficeFileError, number> = {
  [OfficeFileError.Conflict]: 409,
  [OfficeFileError.Forbidden]: 403,
  [OfficeFileError.InvalidFile]: 400,
  [OfficeFileError.Io]: 500,
  [OfficeFileError.InUse]: 423,
  [OfficeFileError.TooLarge]: 413,
  [OfficeFileError.Unsupported]: 415,
};

function reply(result: OfficeResult<unknown>, status?: number): Response {
  return Response.json(result, { headers, status: status ?? ('code' in result ? statusByError[result.code] : 200) });
}

export const success = (value: unknown) => reply({ success: true, value });
export const failure = (code: OfficeFileError, status?: number) => reply({ success: false, code }, status);

function snapshot(file: OfficeFileSnapshot<OfficePackageInfo> | OfficeOpenResult<OfficePackageInfo>, filePath: string) {
  const recovery = 'recovery' in file ? file.recovery : undefined;
  return success({
    ...file, filePath, bytes: Buffer.from(file.bytes).toString('base64'),
    recovery: recovery && { ...recovery, bytes: Buffer.from(recovery.bytes).toString('base64') },
  });
}

/** A missing or inaccurate Content-Length must not bypass package admission limits. */
export async function readBytes(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new OfficePackageException(OfficeFileError.TooLarge, 'Package too large');
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  if (!request.body) throw new OfficePackageException(OfficeFileError.InvalidFile, 'Missing package');
  const reader = request.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch((): void => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

interface Session {
  agentId: string;
  owner: number;
  name: string;
  lastSeen: number;
}

// Different handles for different tabs. An abandoned tab cannot permanently block deletion.
const DELETE_PROTECTION_MS = 10 * OFFICE_HEARTBEAT_MS;
const IDLE_TIMEOUT_MS = 24 * 60 * OFFICE_HEARTBEAT_MS;
const MAX_OPEN_HANDLES = 1024;
const requestAgent = (request: Request) => request.headers.get(AGENT_HEADER) ?? AgentId.Main;
const fileKey = (name: string) => name.normalize('NFC').toLowerCase();

/** One local workspace. Authentication and origin checks belong to the enclosing HTTP server. */
export function createOfficeApi(root: string, onDeleted?: (name: string) => void, editors?: OnlineEditors) {
  const workspace = createWorkspace(root);
  const sessions = new Map<string, Session>();
  const queues = new Map<string, Promise<void>>();
  let nextOwner = 0;

  function release(id: string, session: Session): void {
    editors?.release(id);
    workspace.resolve(session.name).store.release(session.owner, id);
    sessions.delete(id);
  }

  // OfficeFileStore serializes actual writes. Include handle allocation, release and delete here.
  async function serial(name: string, run: () => Promise<Response>): Promise<Response> {
    const key = fileKey(name);
    const work = (queues.get(key) ?? Promise.resolve()).then(run);
    const tail = work.then((): void => undefined, (): void => undefined);
    queues.set(key, tail);
    try {
      return await work;
    } finally {
      if (queues.get(key) === tail) queues.delete(key);
    }
  }

  async function byName(request: Request, route: string, name: string): Promise<Response> {
    const { format, store, file } = workspace.resolve(name);
    if (route === OfficeRoute.Upload || route === OfficeRoute.Create) {
      const bytes = route === OfficeRoute.Upload ? await readBytes(request, format.maxFileBytes) : format.blank();
      return success(await workspace.add(name, bytes));
    }
    if (route === OfficeRoute.Delete || route === OfficeRoute.Rename) {
      const related = [...sessions].filter(([, session]) => fileKey(session.name) === fileKey(name));
      if (related.some(([, session]) => Date.now() - session.lastSeen < DELETE_PROTECTION_MS)) {
        return failure(OfficeFileError.InUse);
      }
      for (const [id, session] of related) release(id, session);
      if (route === OfficeRoute.Rename) {
        const changed = await workspace.rename(name, new URL(request.url).searchParams.get('name') ?? '');
        if (changed.filePath !== name) onDeleted?.(name);
        return success(changed);
      }
      await workspace.remove(name);
      onDeleted?.(name);
      return success(null);
    }

    if (sessions.size >= MAX_OPEN_HANDLES) {
      for (const [id, session] of sessions) {
        if (Date.now() - session.lastSeen >= IDLE_TIMEOUT_MS) release(id, session);
      }
      if (sessions.size >= MAX_OPEN_HANDLES) return failure(OfficeFileError.InUse);
    }
    const owner = ++nextOwner;
    const opened = await store.open(owner, file);
    if (!opened.success) return reply(opened);
    const { sessionId, bytes } = opened.value;
    if (route === OfficeRoute.Download) {
      store.release(owner, sessionId);
      const encoded = encodeURIComponent(name.split('/').pop()!).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      return new Response(new Uint8Array(bytes), { headers: {
        ...headers, 'Content-Type': format.mime, 'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
      } });
    }
    sessions.set(sessionId, { agentId: requestAgent(request), owner, name, lastSeen: Date.now() });
    editors?.opened(sessionId, file);
    return snapshot(opened.value, name);
  }

  async function bySession(request: Request, url: URL, id: string, session: Session): Promise<Response> {
    if (!sessions.has(id)) return failure(OfficeFileError.Forbidden);
    const { name, owner } = session;
    const { format, store } = workspace.resolve(name);
    session.lastSeen = Date.now();
    switch (url.pathname) {
      case OfficeRoute.KeepAlive:
        return success(null);
      case OfficeRoute.Release:
        release(id, session);
        return success(null);
      case OfficeRoute.DiscardDraft:
        return reply(await store.discardDraft(owner, id));
      case OfficeRoute.Read: {
        const result = await store.read(owner, id);
        return result.success ? snapshot(result.value, name) : reply(result);
      }
      case OfficeRoute.Checkpoint:
      case OfficeRoute.Save: {
        const baseVersion = url.searchParams.get('baseVersion') ?? '';
        const revision = Number(url.searchParams.get('revision'));
        if (!/^[a-f0-9]{64}$/.test(baseVersion) || !Number.isSafeInteger(revision) || revision < 1) {
          return failure(OfficeFileError.InvalidFile);
        }
        const bytes = await readBytes(request, format.maxFileBytes);
        const write = { sessionId: id, baseVersion, revision, bytes };
        return reply(url.pathname === OfficeRoute.Save ? await store.save(owner, write) : await store.checkpoint(owner, write));
      }
      default:
        return failure(OfficeFileError.InvalidFile, 404);
    }
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname;
    if (!routes.has(route)) return failure(OfficeFileError.InvalidFile, 404);
    const get = route === OfficeRoute.List || route === OfficeRoute.Download;
    if (request.method !== (get ? Method.Get : Method.Post)) return failure(OfficeFileError.InvalidFile, 405);
    try {
      switch (route) {
        case OfficeRoute.List:
          return success(await workspace.list());
        case OfficeRoute.Upload:
        case OfficeRoute.Create:
        case OfficeRoute.Open:
        case OfficeRoute.Download:
        case OfficeRoute.Rename:
        case OfficeRoute.Delete: {
          const name = url.searchParams.get('filePath') ?? '';
          return await serial(name, () => byName(request, route, name));
        }
        default: {
          const id = url.searchParams.get('sessionId') ?? '';
          const session = sessions.get(id);
          if (!session || session.agentId !== requestAgent(request)) return failure(OfficeFileError.Forbidden);
          return await serial(session.name, () => bySession(request, url, id, session));
        }
      }
    } catch (error) {
      if (error instanceof OfficePackageException) return failure(error.code);
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return failure(OfficeFileError.InvalidFile, 404);
      console.error('[OfficeApi] Request failed:', error);
      return failure(OfficeFileError.Io);
    }
  }

  return Object.assign(handle, {
    hasSessions: () => sessions.size > 0,
    releaseAgent(agentId: string) {
      for (const [id, session] of sessions) {
        if (session.agentId === agentId) release(id, session);
      }
    },
  });
}
