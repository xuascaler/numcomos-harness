import { mkdirSync, realpathSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { checkCoworkWorkingDirectory } from '../../main/libs/coworkWorkingDirectory';
import { AgentId } from '../../shared/agent/constants';
import type { FolderListing, WorkspaceAgent } from './constants';
import { safeDirectory, validName } from './paths';

function within(root: string, path: string) {
  const suffix = relative(root, path);
  return !suffix || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

// User-provided paths must already exist. Never create a missing directory on an unplugged volume.
function existing(input: string): string {
  if (!isAbsolute(input) || !checkCoworkWorkingDirectory(input).ok) throw new TypeError('Invalid working directory');
  return safeDirectory(realpathSync.native(input));
}

export function createDirectories(directory: string, agentDataDir?: string, disk?: string, defaultProject?: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const home = safeDirectory(directory);
  const mainData = resolve(agentDataDir || join(home, 'agent'));
  mkdirSync(mainData, { recursive: true, mode: 0o700 });
  const mainDataDir = safeDirectory(mainData);
  const fallback = defaultProject || join(home, 'documents');
  if (!disk && !checkCoworkWorkingDirectory(fallback, { recreatableDirectories: [fallback] }).ok) {
    throw new TypeError('Invalid project directory');
  }
  const documents = disk ? existing(disk) : safeDirectory(fallback);
  const workspaces = safeDirectory(home, 'workspaces', true);
  for (const folder of [documents, workspaces]) {
    if (within(folder, mainDataDir) || within(mainDataDir, folder)) throw new TypeError('Unsafe workspace');
  }

  function project(path: string): string {
    // Session and runtime state may not be selected as a file workspace.
    const internalProject = within(join(home, 'documents'), path);
    if ((within(home, path) && !internalProject) || within(mainDataDir, path)
      || [home, mainDataDir].some(dir => within(path, dir) && !relative(path, dir).split(sep).some(part => part.startsWith('.')))) {
      throw new TypeError('Application data cannot be a workspace');
    }
    return path;
  }

  const globalDirectory = project(documents);
  const diskRoot = disk ? globalDirectory : undefined;

  function validate(input: string) {
    const path = existing(input.trim());
    if (diskRoot && !within(diskRoot, path)) throw new TypeError('Directory outside mounted disk');
    return project(path);
  }

  async function browse(path: string, create?: unknown): Promise<FolderListing> {
    if (create !== undefined) {
      if (typeof create !== 'string' || !validName(create) || create.startsWith('.')) throw new TypeError();
      const child = join(path, create);
      await mkdir(child, { mode: 0o700 });
      path = validate(child);
    }
    let parent: string | undefined;
    if (dirname(path) !== path) {
      try { parent = validate(dirname(path)); } catch { /* Mount or application boundary. */ }
    }
    const children = (await readdir(path, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && validName(entry.name))
      .map(entry => join(path, entry.name))
      .filter(child => {
        try { return project(child) === child; } catch { return false; }
      }).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    return { path, parent, children };
  }

  function dataDirectory(id: string) {
    if (!validName(id)) throw new TypeError('Invalid agent');
    return id === AgentId.Main ? safeDirectory(mainDataDir) : safeDirectory(home, 'workspaces/' + id + '/agent', true);
  }

  function present(agent: WorkspaceAgent) {
    const configuredDirectory = agent.workingDirectory || '';
    return { ...agent, workingDirectory: configuredDirectory || globalDirectory, configuredDirectory };
  }

  function workingDirectory(agent: WorkspaceAgent): string {
    const selected = present(agent).workingDirectory;
    const root = validate(selected);
    // A missing mount or replaced directory should never redirect a saved project.
    if (root !== selected) throw new TypeError('Working directory changed');
    return root;
  }

  return { home, diskRoot, globalDirectory, present, validate, browse, workingDirectory, dataDirectory };
}
