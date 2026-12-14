import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { OfficeFileError } from '../../shared/office/core/officeFile';
import { parentFolder, rejectPath, safeDirectory, safeFilePath, safeOutputPath, validName, validPath } from './paths';

export const MAX_FILE_BYTES = 80 * 1024 * 1024;
const MAX_COLLISION_ATTEMPTS = 500;

export function hash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Recheck the inode after opening. Never follow a substituted final link. */
export async function readFile(root: string, name: string): Promise<Buffer> {
  const file = safeFilePath(root, name);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const current = await fs.lstat(safeFilePath(root, name));
    if (!stat.isFile() || stat.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev) rejectPath();
    if (stat.size > MAX_FILE_BYTES) rejectPath(OfficeFileError.TooLarge);
    const bytes = Buffer.alloc(stat.size);
    for (let pos = 0; pos < stat.size;) {
      const { bytesRead } = await handle.read(bytes, pos, stat.size - pos, pos);
      if (!bytesRead) rejectPath(OfficeFileError.Conflict);
      pos += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function staged<T>(root: string, name: string, bytes: Uint8Array, publish: (temporary: string) => Promise<T>) {
  if (!validPath(name)) rejectPath(OfficeFileError.InvalidFile);
  const parent = safeDirectory(root, parentFolder(name), true);
  const temporary = path.join(parent, '.' + randomUUID() + '.tmp');
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    return await publish(temporary);
  } finally {
    await handle.close();
    await fs.unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/** Publish without replacing an existing document, including concurrent uploads. */
export function addFile(root: string, name: string, bytes: Uint8Array) {
  return staged(root, name, bytes, async temporary => {
    const { name: stem, ext, dir } = path.posix.parse(name);
    for (let index = 1; index <= MAX_COLLISION_ATTEMPTS; index++) {
      const filePath = index === 1 ? name : path.posix.join(dir, stem + ' ' + index + ext);
      try {
        await fs.link(temporary, safeOutputPath(root, filePath));
        return { filePath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    return rejectPath(OfficeFileError.Conflict);
  });
}

export function replaceFile(root: string, name: string, bytes: Uint8Array, baseVersion: string | null) {
  safeFilePath(root, name);
  return staged(root, name, bytes, async temporary => {
    if (baseVersion !== null && hash(await readFile(root, name)) !== baseVersion) rejectPath(OfficeFileError.Conflict);
    await fs.rename(temporary, safeFilePath(root, name));
    return { filePath: name, version: hash(bytes) };
  });
}

export async function renameFile(root: string, name: string, newName: string) {
  const file = safeFilePath(root, name);
  if (!validName(newName) || path.extname(name).toLowerCase() !== path.extname(newName).toLowerCase()) {
    rejectPath(OfficeFileError.InvalidFile);
  }
  const filePath = path.posix.join(parentFolder(name), newName);
  if (filePath === name) return { filePath };
  const target = safeOutputPath(root, filePath);
  try {
    await fs.link(file, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') rejectPath(OfficeFileError.Conflict);
    throw error;
  }
  try {
    await fs.unlink(file);
  } catch (error) {
    await fs.unlink(target);
    throw error;
  }
  return { filePath };
}
