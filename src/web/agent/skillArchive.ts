import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';

import { unzipSync, zipSync } from 'fflate';

import { OfficePackageException, readOfficeZip } from '../../main/office/core/officeZip';
import { resolveWithin } from '../../main/skills/skillInstallTarget';
import { ignoredSkillPath, SkillArchive, SkillError } from '../../shared/localWeb/skillConstants';
import { OfficeFileError } from '../../shared/office/core/officeFile';
import { safeDirectory, safeFilePath, validPath } from '../workspaces/paths';

const { Limits, File } = SkillArchive;

export interface Archive {
  bytes: Uint8Array;
  packageName?: string;
  // GitHub ZIPs wrap the repository contents in one directory.
  github?: { subdir: string; repo: string };
}

/** Never run git, npm or a shell on user input. */
export async function githubSkillArchive(source: string, signal: AbortSignal): Promise<Archive> {
  const parts = source.trim().replace(/^https:\/\/(?:www\.)?github\.com\//i, '').replace(/\/$/, '').split('/');
  const [owner, rawRepo = '', kind, ref, ...rest] = parts;
  const repo = rawRepo.replace(/\.git$/i, '');
  const valid = (s: string) => /^[\w-][\w.-]{0,127}$/.test(s);
  if (!valid(owner) || !valid(repo) || (parts.length !== 2 && (!['tree', 'blob'].includes(kind) || !valid(ref)))) {
    throw new Error(SkillError.Source);
  }
  if (kind === 'blob' && rest.pop() !== File) throw new Error(SkillError.Source);
  const subdir = decodeURIComponent(rest.join('/'));
  if (subdir && !validPath(subdir)) throw new Error(SkillError.Source);
  const bytes = await fetch('https://codeload.github.com/' + owner + '/' + repo + '/zip/' + (ref || 'HEAD'), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]), redirect: 'error', credentials: 'omit',
  }).then(async response => {
    if (!response.ok || !response.body) throw new Error(SkillError.Download);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > Limits.maxFileBytes) throw new Error(SkillError.TooLarge);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }).catch(error => {
    if (error instanceof Error && error.message === SkillError.TooLarge) throw error;
    throw new Error(SkillError.Download);
  });
  return { bytes, github: { repo, subdir } };
}

/** The desktop provider has already resolved this local path against the active session. */
export function localSkillArchive(source: string): Archive {
  const stat = lstatSync(source);
  if (stat.isFile() && /\.zip$/i.test(source)) {
    if (stat.nlink !== 1 || stat.size > Limits.maxFileBytes) throw new Error(SkillError.Invalid);
    return { bytes: readFileSync(source) };
  }
  if (!stat.isDirectory() && !(stat.isFile() && basename(source) === File)) throw new Error(SkillError.Source);
  const root = safeDirectory(stat.isFile() ? dirname(source) : source);
  const entries: Record<string, Uint8Array> = Object.create(null);
  let size = 0;
  let count = 0;
  function add(folder: string) {
    for (const entry of readdirSync(safeDirectory(root, folder), { withFileTypes: true })) {
      const relative = posix.join(folder, entry.name);
      if (ignoredSkillPath(relative)) continue;
      if (!validPath(relative) || ++count > Limits.maxParts) throw new Error(SkillError.Invalid);
      if (entry.isDirectory()) {
        add(relative);
        continue;
      }
      const file = safeFilePath(root, relative);
      const length = lstatSync(file).size;
      size += length;
      if (size > Limits.maxExpandedBytes || length > Limits.maxPartBytes) throw new Error(SkillError.TooLarge);
      entries[posix.join(basename(root), relative)] = readFileSync(file);
    }
  }
  add('');
  const bytes = zipSync(entries, { level: 1 });
  if (bytes.length > Limits.maxFileBytes) throw new Error(SkillError.TooLarge);
  return { bytes };
}

export interface StagedSkills {
  alwaysReview?: boolean;
  staging: string;
  roots: string[];
}

export function cleanStaging({ staging }: StagedSkills) {
  rmSync(staging, { force: true, recursive: true });
}

export function stageSkills(directory: string, { bytes, github, packageName }: Archive): StagedSkills {
  if (packageName && (!validPath(packageName) || packageName.includes('/'))) throw new Error(SkillError.Invalid);
  // The existing ZIP reader validates CRC, names and actual expanded bounds before we unpack anything.
  let names: string[];
  try { names = readOfficeZip(bytes, Limits).names; }
  catch (error) {
    if (error instanceof OfficePackageException && error.code === OfficeFileError.TooLarge) throw new Error(SkillError.TooLarge);
    throw new Error(SkillError.Invalid);
  }
  const prefix = github ? names[0]?.split('/')[0] + '/' + (github.subdir ? github.subdir + '/' : '') : '';
  const files = names.filter(name => name.startsWith(prefix) && !name.endsWith('/') && !ignoredSkillPath(name));
  if (files.some(name => !validPath(name))) throw new Error(SkillError.Invalid);
  const manifests = files.filter(name => posix.basename(name) === File);
  if (!manifests.length) throw new Error(SkillError.Missing);
  // Prefer the outermost manifest: examples included within a skill are not extra installations.
  const folders = manifests.map(name => name.slice(0, -File.length)).sort((a, b) => a.length - b.length);
  const roots: string[] = [];
  for (const folder of folders) if (!roots.some(parent => folder.startsWith(parent))) roots.push(folder);
  if (roots.length > 100) throw new Error(SkillError.TooLarge);
  const contents = unzipSync(bytes);
  const bundle: StagedSkills = { staging: mkdtempSync(join(directory, '.install-')), roots: [], alwaysReview: !!packageName };
  try {
    for (const folder of roots) {
      const leaf = github && !github.subdir && folder === prefix ? github.repo : posix.basename(folder);
      const root = join(bundle.staging, String(bundle.roots.length), leaf || packageName || 'package');
      for (const name of files) {
        if (!name.startsWith(folder)) continue;
        const target = resolveWithin(root, name.slice(folder.length));
        mkdirSync(dirname(target), { mode: 0o700, recursive: true });
        // Always create plain files, even for entries with symlink attributes.
        writeFileSync(target, contents[name], { flag: 'wx', mode: 0o600 });
      }
      bundle.roots.push(root);
    }
    return bundle;
  } catch (error) {
    cleanStaging(bundle);
    throw error;
  }
}
