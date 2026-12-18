import {
  getLibraryArtifactTypeForExtension, getLibraryCategoryForExtension, LIBRARY_INDEX_POLICY_VERSION,
  LibraryAvailability, LibraryCategory, LibraryChangeReason, LibraryErrorCode, LibraryGridCursorKind, LibraryGridLimits,
  LibraryGridProtocol, LibraryIndexPhase, LibraryItemKind, LibraryLimits, LibraryLocalProtocol, LibraryLocalSort, LibraryOrigin,
} from '@shared/library/constants';
import { getLibraryGridQueryKey } from '@shared/library/gridOrdering';
import { compareLibraryLocalItems, getLibraryLocalOrderKey } from '@shared/library/localOrdering';
import type {
  LibraryChangedPayload, LibraryLocalTaskFilters, LibraryResult, LibrarySessionRef, LocalArtifactItem,
} from '@shared/library/types';

import { agentCwd, getAgentId } from './api';
import { enterprise } from './enterpriseHost';
import { directory, errorMessage, t, virtualPath } from './files';
import { managedOwner } from './managed';
import { saveFileCopy } from './workspaceDialog';

const ok = <T>(data: T) => ({ success: true, data } as const);
const unavailable = (error?: unknown) => ({
  success: false, code: LibraryErrorCode.NotAvailable, error: errorMessage(error),
} as const);
const invalidCursor = () => ({ success: false, code: LibraryErrorCode.InvalidCursor, error: t('libraryInvalidLocalData') } as const);

async function itemIdForPath(path: string) {
  if (path.length <= LibraryLimits.MaxIdentifierLength) return path;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

const starKey = (id: string) => 'lobster-web-stars:' + (enterprise || managedOwner ? (enterprise?.scope ?? managedOwner) + ':' : '') + id;
function favorites(agentId: string): string[] {
  const data = localStorage.getItem(starKey(agentId));
  try { return data ? JSON.parse(data) : []; } catch { return []; }
}

/** The directory is the source of truth; a new conversation for this agent sees the same files. */
async function query(filters: LibraryLocalTaskFilters = {}) {
  const agentId = getAgentId();
  const cwd = agentCwd(agentId);
  const files = await directory('', agentId, true);
  if (agentId !== getAgentId() || cwd !== agentCwd(agentId)) throw new Error('Workspace changed');
  const stars = favorites(agentId);
  const latest = files.reduce((max, file) => Math.max(max, file.modifiedAt), 0);
  const session: LibrarySessionRef = {
    agentId, sessionId: await itemIdForPath(cwd), title: t('webFiles'),
    createdAt: latest, updatedAt: latest, lastRelatedAt: latest,
  };
  const items: LocalArtifactItem[] = [];
  for (const file of files) {
    if (file.isDirectory || !file.name.toLowerCase().includes(filters.keyword?.toLowerCase() ?? '')) continue;
    const extension = file.name.match(/\.[^.]+$/)?.[0].toLowerCase() ?? '';
    const artifactType = getLibraryArtifactTypeForExtension(extension);
    const category = getLibraryCategoryForExtension(extension);
    if (!artifactType || category === LibraryCategory.All) continue;
    if (filters.category && filters.category !== LibraryCategory.All && filters.category !== category) continue;
    const filePath = virtualPath(file.filePath, agentId, cwd);
    const itemId = await itemIdForPath(filePath);
    const isFavorite = stars.includes(itemId);
    if (!isFavorite && filters.favoritesOnly) continue;
    items.push({
      itemKind: LibraryItemKind.LocalArtifact, itemId, title: file.name, category,
      sortTime: file.modifiedAt, createdAt: file.modifiedAt, sizeBytes: file.size, fileMtimeMs: file.modifiedAt,
      artifactType, extension, filePath, latestSession: session, isFavorite, relatedSessionCount: 1,
      origin: LibraryOrigin.Manual, availability: LibraryAvailability.Available,
    });
  }
  items.sort(compareLibraryLocalItems);
  return { items, session, counts: { total: items.length, available: items.length, missing: 0 } };
}

/** The original list and task grid validate separate v2 and v1 cursor shapes against their page tails. */
function page(items: LocalArtifactItem[], cursor: string | undefined, size: number, grid?: LibraryLocalTaskFilters) {
  function encode(item: LocalArtifactItem) {
    const key = getLibraryLocalOrderKey(item);
    const payload = grid ? {
      kind: LibraryGridCursorKind.TaskItems, version: LibraryGridProtocol.Version, sort: LibraryLocalSort.RecentTask,
      queryKey: getLibraryGridQueryKey(grid), sessionId: key.sessionId, itemId: key.itemId, artifactSortTime: key.artifactSortTime,
    } : { version: LibraryLocalProtocol.Version, sort: LibraryLocalSort.RecentTask, ...key };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  const start = cursor ? items.findIndex(item => encode(item) === cursor) + 1 : 0;
  if (cursor && !start) return;
  const end = start + Math.max(1, Math.floor(size));
  const list = items.slice(start, end);
  const hasMore = end < items.length;
  return { list, nextCursor: hasMore ? encode(list[list.length - 1]) : undefined, hasMore };
}

export function createWorkspaceLibrary(): Window['electron']['library'] {
  const listeners = new Set<(payload: LibraryChangedPayload) => void>();
  const changed = (reason: LibraryChangeReason) => listeners.forEach(listener => listener({ reason }));
  async function status() {
    const { items } = await query();
    return ok({
      phase: LibraryIndexPhase.Idle, trackedCount: items.length, availableCount: items.length, missingCount: 0,
      watchedDirectoryCount: 0, watcherDegraded: false,
    });
  }
  async function download(id: string): Promise<LibraryResult<null>> {
    const entry = (await query()).items.find(item => item.itemId === id);
    return entry && (await saveFileCopy(entry.filePath)).success ? ok(null) : unavailable();
  }
  return {
    async listLocal(options = {}) {
      const { counts, items } = await query(options);
      const result = page(items, options.cursor, Math.min(options.pageSize ?? LibraryLimits.DefaultPageSize, LibraryLimits.MaxPageSize));
      if (!result) return invalidCursor();
      return ok({ protocolVersion: LibraryLocalProtocol.Version, sort: LibraryLocalSort.RecentTask,
        ...result, counts });
    },
    async listLocalTaskGroups(options = {}) {
      const { counts, session, items } = await query(options);
      const groups = items.length ? [{ session, matchedFileCount: items.length, previewItems: items.slice(0, LibraryGridLimits.PreviewCount) }] : [];
      return ok({ protocolVersion: LibraryGridProtocol.Version, sort: LibraryLocalSort.RecentTask, groups, counts, hasMoreTasks: false });
    },
    async listLocalTaskItems(options) {
      const { session, items } = await query(options);
      if (options.sessionId !== session.sessionId) return unavailable();
      const result = page(items, options.itemCursor,
        Math.min(options.pageSize ?? LibraryGridLimits.ItemPageSize, LibraryGridLimits.MaxItemPageSize), options);
      if (!result) return invalidCursor();
      const { list, nextCursor, hasMore } = result;
      return ok({ protocolVersion: LibraryGridProtocol.Version, sort: LibraryLocalSort.RecentTask, session,
        matchedFileCount: items.length, items: list, nextItemCursor: nextCursor, hasMoreItems: hasMore });
    },
    async getLocalItems({ itemIds }) {
      const { items } = await query();
      const known = new Set(items.map(item => item.itemId));
      return ok({ items: items.filter(item => itemIds.includes(item.itemId)), unavailableItemIds: itemIds.filter(id => !known.has(id)) });
    },
    async getLocalDetail(itemId) {
      const item = (await query()).items.find(entry => entry.itemId === itemId);
      return item ? ok({ item, sessions: [] }) : unavailable();
    },
    async addLocalFiles(filePaths) {
      const { items } = await query();
      const known = new Set(items.map(item => item.filePath));
      changed(LibraryChangeReason.FileChanged);
      return ok({ items: items.filter(item => filePaths.includes(item.filePath)), ignoredPaths: filePaths.filter(path => !known.has(path)) });
    },
    async setFavorite({ itemId, favorite }) {
      const agentId = getAgentId();
      if (!(await query()).items.some(item => item.itemId === itemId)) return unavailable();
      const stars = new Set(favorites(agentId));
      if (favorite) stars.add(itemId);
      else stars.delete(itemId);
      localStorage.setItem(starKey(agentId), JSON.stringify([...stars]));
      changed(LibraryChangeReason.Favorite);
      return ok({ favorite });
    },
    onChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    recordCandidates: async items => ok({ recorded: 0, ignored: items.length }),
    getIndexStatus: status, repairIndex: status, openLocal: download, revealLocal: download,
    listCloud: async () => ok({ list: [], hasMore: false, counts: { sharedFile: 0, deployedSite: 0 },
      sharedStatusCounts: { all: 0, live: 0, disabled: 0 } }),
    getBackfillState: async () => ok({ policyVersion: LIBRARY_INDEX_POLICY_VERSION, completedAt: Date.now() }),
    setBackfillState: async state => ok(state),
  };
}
