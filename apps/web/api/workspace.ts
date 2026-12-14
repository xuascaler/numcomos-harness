import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const Tool = { list: 'workspace_list', read: 'workspace_read', write: 'workspace_write' } as const;

export class Workspace {
  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  private path(name: unknown) {
    if (typeof name !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(name) ||
        Buffer.byteLength(name) > 240 || /[. ]$/.test(name)) throw new RangeError();
    return join(this.root, name);
  }

  list() {
    return readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => entry.name);
  }

  read(name: unknown) {
    const fd = openSync(this.path(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512000) throw new RangeError();
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }

  write(name: unknown, content: unknown) {
    const path = this.path(name);
    if (typeof content !== 'string' || Buffer.byteLength(content) > 512000) throw new RangeError();
    const tmp = join(this.root, '.' + randomUUID());
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    try { renameSync(tmp, path); } catch (error) { unlinkSync(tmp); throw error; }
  }

  remove(name: unknown) {
    unlinkSync(this.path(name));
  }
}
