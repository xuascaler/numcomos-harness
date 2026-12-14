import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { OfficePackageException } from '../../main/office/core/officeZip';
import { OfficeFileError } from '../../shared/office/core/officeFile';

export function rejectPath(code: OfficeFileError = OfficeFileError.Forbidden): never {
  throw new OfficePackageException(code, 'Invalid workspace path');
}

export function validName(name: string): boolean {
  return !!name && name === name.trim() && !name.startsWith('.') && !name.endsWith('.')
    && !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= 200;
}

/** Use the same POSIX relative paths in the file panel, the upload API and agent tools. */
export function validPath(name: string): boolean {
  return name.length <= 2048 && name.split('/').every(validName);
}

export function safeDirectory(root: string, folder = '', create = false): string {
  if (folder && !validPath(folder)) rejectPath(OfficeFileError.InvalidFile);
  const base = path.resolve(root);
  if (!lstatSync(base).isDirectory()) rejectPath();
  const canonical = realpathSync.native(base);
  let current = canonical;
  for (const component of folder ? folder.split('/') : []) {
    current = path.join(current, component);
    if (create && !lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!lstatSync(current).isDirectory()) rejectPath();
  }
  const relative = path.relative(canonical, realpathSync.native(current));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) rejectPath();
  return current;
}

export function parentFolder(filePath: string): string {
  const parent = path.posix.dirname(filePath);
  return parent === '.' ? '' : parent;
}

function resolveFile(root: string, filePath: string, requireExisting: boolean): string {
  if (!validPath(filePath)) rejectPath(OfficeFileError.InvalidFile);
  const parent = safeDirectory(root, parentFolder(filePath));
  const file = path.join(parent, path.posix.basename(filePath));
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info ? !info.isFile() || info.nlink !== 1 : requireExisting) rejectPath();
  return file;
}

export function safeFilePath(root: string, filePath: string): string {
  return resolveFile(root, filePath, true);
}

export function safeOutputPath(root: string, filePath: string): string {
  return resolveFile(root, filePath, false);
}
