import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { type FileEntry, officeKind, transferLimit } from '../contract';

export const Tool = { list: 'workspace_list', read: 'workspace_read', write: 'workspace_write' } as const;
const valid = (name: string) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. ()-]{0,149}$/u.test(name) &&
  !/[. ]$/.test(name) && Buffer.byteLength(name) <= 240 && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);

export function validWorkspacePath(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  const parts = name.split('/');
  return parts.length <= 16 && parts.every(valid);
}

export function workspaceStats(root: string) {
  const limit = Number(process.env.WORKSPACE_QUOTA_MB ?? 0) * 1048576;
  if (!limit) return;
  let used = 0;
  const folders = [root];
  while (folders.length) {
    const dir = folders.pop()!;
    if (!lstatSync(dir).isDirectory()) throw new RangeError();
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) used += entry.size;
    }
  }
  return { used, limit };
}

export class Workspace {
  constructor(readonly root: string) {
    const quota = Number(process.env.WORKSPACE_QUOTA_MB ?? 0);
    if (!Number.isSafeInteger(quota) || quota < 0 || quota > 1e8) throw new Error('Invalid workspace quota');
    mkdirSync(root, { recursive: true });
  }

  private access<T>(name: unknown, operation: (path: string, parent: string) => T): T {
    if (!validWorkspacePath(name)) throw new RangeError();
    const parts = name.split('/');
    const leaf = parts.pop()!;
    const handles: number[] = [];
    let parent = this.root;
    try {
      for (const segment of ['', ...parts]) {
        const dir = join(parent, segment);
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new RangeError();
        if (process.platform === 'linux') {
          // Keep each lookup anchored even if a connector swaps a parent during the operation.
          const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
          handles.push(fd);
          parent = '/proc/self/fd/' + fd;
        } else parent = dir;
      }
      return operation(join(parent, leaf), parent);
    } finally { for (const fd of handles) closeSync(fd); }
  }

  entries(folder = '', metadata = false) {
    return this.access(folder ? folder + '/index' : 'index', (_, parent) => {
      const entries: FileEntry[] = [];
      for (const name of readdirSync(parent)) {
        if (!valid(name)) continue;
        const stat = lstatSync(join(parent, name), { throwIfNoEntry: false });
        if (stat && (stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) {
          entries.push({ name, directory: stat.isDirectory(), size: stat.size,
            ...(metadata && { modifiedAt: Math.trunc(stat.mtimeMs) }) });
        }
      }
      return entries.sort((a,b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    });
  }

  list(folder = '') {
    return this.entries(folder).map(e => (folder ? folder + '/' : '') + e.name + (e.directory ? '/' : ''));
  }

  inventory(folder = '') {
    const queue = [folder];
    const files: FileEntry[] = [];
    let remaining = 10000;
    while (queue.length) {
      const prefix = queue.pop()!;
      for (const entry of this.entries(prefix, true)) {
        if (--remaining < 0) throw new RangeError();
        const path = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.directory) {
          if (path.split('/').length < 16) queue.push(path);
        } else files.push({ ...entry, path });
      }
    }
    return files;
  }

  rename(name: unknown, target: unknown) {
    if (typeof name !== 'string' || typeof target !== 'string' || !valid(target)) throw new SyntaxError();
    if (officeKind(name) !== officeKind(target)) throw new SyntaxError();
    return this.access(name, (path, parent) => {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1) throw new RangeError();
      if (basename(path) === target) return name;
      // Link first so a concurrent upload can never be overwritten by rename.
      const destination = join(parent, target);
      linkSync(path, destination);
      try { unlinkSync(path); } catch (error) { unlinkSync(destination); throw error; }
      return name.slice(0, name.lastIndexOf('/') + 1) + target;
    });
  }

  mkdir(name: unknown) {
    this.access(name, path => {
      if (String(name).split('/').length >= 16) throw new RangeError();
      mkdirSync(path, { mode: 0o700 });
    });
  }

  download(name: unknown, limit = transferLimit) {
    return this.access(name, path => {
      if (!lstatSync(path).isFile()) throw new RangeError();
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new RangeError();
        return readFileSync(fd);
      } finally { closeSync(fd); }
    });
  }

  read(name: unknown) {
    const bytes = this.download(name, 512000);
    if (bytes.includes(0)) throw new RangeError();
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new RangeError(); }
  }

  private save(name: unknown, bytes: Buffer, unique: boolean, exclusive = false) {
    return this.access(name, (path, parent) => {
      const quota = workspaceStats(this.root);
      if (quota) {
        const prior = unique ? undefined : lstatSync(path, { throwIfNoEntry: false });
        const replaced = prior?.isFile() && prior.nlink === 1 ? prior.size : 0;
        if (bytes.length > replaced && quota.used - replaced + bytes.length > quota.limit) throw new RangeError();
      }
      const tmp = join(parent, '.' + randomUUID());
      const file = basename(path);
      const index = file.lastIndexOf('.');
      const stem = index < 0 ? file : file.slice(0, index);
      const ext = index < 0 ? '' : file.slice(index);
      writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
      let moved = false;
      try {
        if (!unique) {
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new RangeError();
          renameSync(tmp, path);
          moved = true;
          return file;
        }
        for (let n = 0; n < 1000; n++) {
          const candidate = n ? stem + ' (' + n + ')' + ext : file;
          if (!valid(candidate)) throw new RangeError();
          try { linkSync(tmp, join(parent, candidate)); return candidate; }
          catch (error) { if (exclusive || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        throw new RangeError();
      } finally { if (!moved) unlinkSync(tmp); }
    });
  }

  upload(name: unknown, bytes: Buffer) {
    if (bytes.length > transferLimit) throw new RangeError();
    return this.save(name, bytes, true);
  }

  saveOffice(name: string, content: Buffer, create: boolean) {
    if (content.length > transferLimit) throw new RangeError();
    this.save(name, content, create, create);
  }

  create(name: unknown, content: string) {
    if (typeof name === 'string' && officeKind(name)) throw new RangeError();
    this.save(name, Buffer.from(content), true, true);
  }

  write(name: unknown, content: unknown) {
    if (typeof name === 'string' && officeKind(name)) throw new RangeError();
    if (typeof content !== 'string' || Buffer.byteLength(content) > 512000) throw new RangeError();
    this.save(name, Buffer.from(content), false);
  }

  remove(name: unknown) {
    this.access(name, path => {
      const stat = lstatSync(path);
      if (stat.isDirectory()) rmdirSync(path);
      else if (stat.isFile() && stat.nlink === 1) unlinkSync(path);
      else throw new RangeError();
    });
  }
}
