import fs from 'node:fs/promises';
import path from 'node:path';

import { OfficePackageException } from '../../main/office/core/officeZip';
import { OfficeFileError } from '../../shared/office/core/officeFile';
import { officeEditorForPath } from '../../shared/office/editors';
import type { WebHandler } from '../http';
import { failure, readBytes, success } from '../office/api';
import { OfficeRoute } from '../office/constants';
import { FilesRoute, type WorkspaceEntry } from './constants';
import { safeDirectory, safeFilePath, validName } from './paths';
import { addFile, hash, MAX_FILE_BYTES, readFile, renameFile, replaceFile } from './storage';

const Method = { Get: 'GET', Post: 'POST' } as const;
const officeRoutes: Record<string, string> = {
  [FilesRoute.Upload]: OfficeRoute.Upload, [FilesRoute.Delete]: OfficeRoute.Delete,
  [FilesRoute.Download]: OfficeRoute.Download, [FilesRoute.Rename]: OfficeRoute.Rename,
};
const media: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.md': 'text/markdown',
  '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.svg': 'image/svg+xml',
};

const MAX_RECURSIVE_ENTRIES = 5000;
const DEPENDENCIES = 'node_modules';

async function list(root: string, folder: string, recursive: boolean) {
  const results: WorkspaceEntry[] = [];
  const folders = [folder];
  for (let index = 0; index < folders.length; index++) {
    const current = folders[index];
    try {
      const directory = safeDirectory(root, current);
      const names = await fs.readdir(directory);
      for (const name of names) {
        if (!validName(name) || (recursive && name === DEPENDENCIES)) continue;
        try {
          const stat = await fs.lstat(path.join(directory, name));
          if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) continue;
          const filePath = path.posix.join(current, name);
          results.push({ filePath, name, isDirectory: stat.isDirectory(), size: stat.size, modifiedAt: stat.mtimeMs });
          if (recursive && stat.isDirectory()) folders.push(filePath);
          if (recursive && results.length >= MAX_RECURSIVE_ENTRIES) return results;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    } catch (error) {
      // Skip inaccessible descendants, but surface errors in the requested folder.
      if (!index || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
    }
  }
  return results.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
}

export function createFileApi(root: string, office: WebHandler) {
  // Serialize writes, renames and deletes so a version check cannot race another web save.
  let pending = Promise.resolve();
  async function dispatch(request: Request, url: URL): Promise<Response> {
    const route = url.pathname;
    const name = url.searchParams.get('filePath') ?? '';
    if (route === FilesRoute.List) return success(await list(root, name, url.searchParams.get('recursive') === '1'));
    if (officeEditorForPath(name)) {
      const target = officeRoutes[route];
      if (!target) return failure(OfficeFileError.Forbidden);
      url.pathname = target;
      return office(new Request(url, request));
    }
    switch (route) {
      case FilesRoute.Download: {
        const bytes = await readFile(root, name);
        const encoded = encodeURIComponent(path.basename(name)).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        return new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': media[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
            'X-File-Version': hash(bytes), 'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
            'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      case FilesRoute.Rename:
        return success(await renameFile(root, name, url.searchParams.get('name') ?? ''));
      case FilesRoute.Delete:
        await fs.unlink(safeFilePath(root, name));
        return success(null);
      case FilesRoute.Upload:
      case FilesRoute.Write: {
        const bytes = request.body ? await readBytes(request, MAX_FILE_BYTES) : new Uint8Array();
        const result = route === FilesRoute.Upload ? await addFile(root, name, bytes)
          : await replaceFile(root, name, bytes, url.searchParams.get('baseVersion'));
        return success(result);
      }
      default:
        return failure(OfficeFileError.InvalidFile, 404);
    }
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const get = url.pathname === FilesRoute.Download || url.pathname === FilesRoute.List;
    if (request.method !== (get ? Method.Get : Method.Post)) return failure(OfficeFileError.InvalidFile, 405);
    try {
      if (get) return await dispatch(request, url);
      const result = pending.then(() => dispatch(request, url));
      pending = result.then((): void => undefined, (): void => undefined);
      return await result;
    } catch (error) {
      if (error instanceof OfficePackageException) return failure(error.code);
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return failure(OfficeFileError.InvalidFile, 404);
      console.error('[WebWorkspace] File operation failed:', error);
      return failure(OfficeFileError.Io);
    }
  };
}
