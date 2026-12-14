import {
  OfficeFileError, type OfficeFileSnapshot, type OfficeOpenResult, type OfficePackageInfo,
  type OfficeResult, type OfficeSaveReceipt, type OfficeWriteRequest,
} from '@shared/office/core/officeFile';

import { OfficeRoute, type OnlineOfficeCall } from '../../../web/office/constants';
import { agentCwd, apiFetch, getAgentId } from '../api';
import { relativePath } from '../files';

type Encoded<T> = Omit<T, 'bytes' | 'recovery'> & { bytes: string };
type OpenResponse<T extends OfficePackageInfo> = Encoded<OfficeOpenResult<T>> & {
  recovery?: Encoded<NonNullable<OfficeOpenResult<T>['recovery']>>;
};
type Query = Record<string, string>;
// Edits, drafts, and releases may finish after the user switches to a different
// agent. An existing handle always belongs to the agent that opened it.
const owners = new Map<string, { agentId: string; filePath: string; cwd: string }>();
const targets = new Map<string, OnlineOfficeCall>();

/** The active conversation may have a different cwd from a background task opening this file. */
export async function withOfficeLocation<T>(path: string, target: OnlineOfficeCall, run: () => Promise<T>) {
  targets.set(path, target);
  try { return await run(); }
  finally { if (targets.get(path) === target) targets.delete(path); }
}

function decode(encoded: string): Uint8Array {
  const raw = atob(encoded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** The Office UI handles version conflicts separately from transport failures. */
async function post<T, Wire = T>(
  route: OfficeRoute, query: Query, init: RequestInit = {}, unpack?: (value: Wire) => T,
  agentId = owners.get(query.sessionId)?.agentId ?? getAgentId(),
  cwd = owners.get(query.sessionId)?.cwd ?? agentCwd(agentId),
): Promise<OfficeResult<T>> {
  try {
    const response = await apiFetch(`${route}?${new URLSearchParams(query)}`, { ...init, method: 'POST' }, agentId, cwd);
    const result: OfficeResult<Wire> = await response.json();
    if (result.success === false && Object.values(OfficeFileError).includes(result.code)) return result;
    if (response.ok && result.success === true) {
      return { success: true, value: unpack ? unpack(result.value) : result.value as unknown as T };
    }
  } catch (error) {
    console.warn('[WebOffice] File request failed:', route, error);
  }
  return { success: false, code: OfficeFileError.Io };
}

function write<T>(route: typeof OfficeRoute.Save | typeof OfficeRoute.Checkpoint, request: OfficeWriteRequest) {
  const { sessionId, baseVersion, revision, bytes } = request;
  const body = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  return post<T>(route, { sessionId, baseVersion, revision: String(revision) }, { body });
}

export const officeHttp = {
  async open<T extends OfficePackageInfo>(filePath: string): Promise<OfficeResult<OfficeOpenResult<T>>> {
    const target = targets.get(filePath);
    const agentId = target?.agentId ?? getAgentId();
    const cwd = target?.cwd ?? agentCwd(agentId);
    let path;
    try { path = target?.relative ?? relativePath(filePath, agentId); }
    catch { return { success: false, code: OfficeFileError.Forbidden }; }
    const result = await post<OfficeOpenResult<T>, OpenResponse<T>>(OfficeRoute.Open, { filePath: path }, {}, value => ({
      ...value,
      filePath,
      bytes: decode(value.bytes),
      recovery: value.recovery && { ...value.recovery, bytes: decode(value.recovery.bytes) },
    } as OfficeOpenResult<T>), agentId, cwd);
    if (result.success) owners.set(result.value.sessionId, { agentId, filePath, cwd });
    return result;
  },
  read: <T extends OfficePackageInfo>(sessionId: string) =>
    post<OfficeFileSnapshot<T>, Encoded<OfficeFileSnapshot<T>>>(OfficeRoute.Read, { sessionId }, {}, value =>
      ({ ...value, filePath: owners.get(sessionId)?.filePath ?? value.filePath, bytes: decode(value.bytes) } as OfficeFileSnapshot<T>)),
  save: (request: OfficeWriteRequest) => write<OfficeSaveReceipt>(OfficeRoute.Save, request),
  checkpoint: (request: OfficeWriteRequest) => write<null>(OfficeRoute.Checkpoint, request),
  discardDraft: (sessionId: string) => post<null>(OfficeRoute.DiscardDraft, { sessionId }),
  keepAlive: (sessionId: string) => post<null>(OfficeRoute.KeepAlive, { sessionId }),
  release: (sessionId: string) => post<null>(OfficeRoute.Release, { sessionId }, { keepalive: true })
    .finally(() => owners.delete(sessionId)),
};
