import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { buildBlankSheetBytes, buildBlankSlidesBytes, buildBlankWordBytes } from '../../main/office/blankDocuments';
import { OfficeFileStore, type OfficeFormat } from '../../main/office/core/officeFileStore';
import { OfficePackageException } from '../../main/office/core/officeZip';
import { inspectSheetPackage } from '../../main/office/sheet/sheetPackage';
import { inspectSlidesPackage } from '../../main/office/slides/slidesPackage';
import { inspectWordPackage } from '../../main/office/word/wordPackage';
import { OfficeFileError, type OfficePackageInfo } from '../../shared/office/core/officeFile';
import { SHEET_EDITOR, SLIDES_EDITOR, WORD_EDITOR } from '../../shared/office/editors';
import { SHEET_PACKAGE_LIMITS } from '../../shared/office/sheet/sheetFile';
import { SLIDES_PACKAGE_LIMITS } from '../../shared/office/slides/slidesFile';
import { WORD_PACKAGE_LIMITS } from '../../shared/office/word/wordFile';
import { safeDirectory, safeFilePath, validPath } from '../workspaces/paths';
import { addFile, renameFile } from '../workspaces/storage';
import type { OfficeEntry } from './constants';

interface WebFormat extends OfficeFormat<OfficePackageInfo> {
  blank: () => Uint8Array;
  mime: string;
}

// Import the desktop validators directly. The desktop format registry also imports Electron.
const formats: WebFormat[] = [
  {
    extension: WORD_EDITOR.extension, maxFileBytes: WORD_PACKAGE_LIMITS.maxFileBytes, inspect: inspectWordPackage,
    logTag: '[WordFiles]', blank: buildBlankWordBytes, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  {
    extension: SHEET_EDITOR.extension, maxFileBytes: SHEET_PACKAGE_LIMITS.maxFileBytes, inspect: inspectSheetPackage,
    logTag: '[SheetFiles]', blank: buildBlankSheetBytes, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  {
    extension: SLIDES_EDITOR.extension, maxFileBytes: SLIDES_PACKAGE_LIMITS.maxFileBytes, inspect: inspectSlidesPackage,
    logTag: '[SlidesFiles]', blank: buildBlankSlidesBytes, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
];

const DRAFTS = '.office-drafts';

function findFormat(name: string): WebFormat | undefined {
  if (!validPath(name)) return undefined;
  return formats.find(format => format.extension === path.extname(name).toLowerCase());
}

function forbidden(): never {
  throw new OfficePackageException(OfficeFileError.Forbidden, 'Outside the Office workspace');
}

function assertSingleFile(file: string, optional = false): void {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat && optional) return;
  if (!stat?.isFile() || stat.nlink !== 1) forbidden();
}

/** One fixed directory per trusted local service. No path supplied by the browser is absolute. */
export function createWorkspace(root: string) {
  root = path.resolve(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) forbidden();
  const directory = realpathSync.native(root);
  const drafts = path.join(directory, DRAFTS);

  function checkRoot(): void {
    if (safeDirectory(directory) !== directory) forbidden();
  }

  function checkDocument(file: string): string {
    checkRoot();
    safeFilePath(directory, path.relative(directory, file).split(path.sep).join('/'));
    // OfficeFileStore keys the recovery draft by the canonical document path.
    const key = createHash('sha256').update(realpathSync.native(file)).digest('hex');
    const draftPath = path.join(drafts, key + '.draft');
    const draftDir = lstatSync(drafts, { throwIfNoEntry: false });
    if (draftDir) {
      if (!draftDir.isDirectory()) forbidden();
      assertSingleFile(draftPath, true);
    }
    return draftPath;
  }

  function capture(requested: string) {
    checkDocument(requested);
    // Validate again at each store access and just before the final atomic replacement.
    return {
      assertAllowed(target = requested) {
        if (!findFormat(path.basename(target))) forbidden();
        safeFilePath(directory, path.relative(directory, target).split(path.sep).join('/'));
        checkDocument(requested);
        if (target !== requested) {
          const canonical = lstatSync(target);
          const original = lstatSync(requested);
          if (canonical.dev !== original.dev || canonical.ino !== original.ino) forbidden();
        }
      },
    };
  }

  const stores = new Map(formats.map(format => [format, new OfficeFileStore(format, drafts, capture)]));

  function resolve(name: string) {
    const format = findFormat(name);
    if (!format) throw new OfficePackageException(OfficeFileError.InvalidFile, 'Invalid document name');
    return { format, store: stores.get(format)!, file: path.join(directory, name) };
  }

  async function list(): Promise<OfficeEntry[]> {
    checkRoot();
    const entries: OfficeEntry[] = [];
    for (const filePath of await fs.readdir(directory)) {
      if (!findFormat(filePath)) continue;
      try {
        const stat = await fs.lstat(path.join(directory, filePath));
        if (stat.isFile() && stat.nlink === 1) {
          entries.push({ filePath, size: stat.size, modifiedAt: stat.mtimeMs });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return entries.sort((a, b) => b.modifiedAt - a.modifiedAt || a.filePath.localeCompare(b.filePath));
  }

  // Stage a complete valid package, then publish it without replacing an existing name.
  async function add(name: string, bytes: Uint8Array) {
    const { format } = resolve(name);
    try {
      format.inspect(bytes);
    } catch (error) {
      if (error instanceof OfficePackageException) throw error;
      throw new OfficePackageException(OfficeFileError.InvalidFile, 'Invalid package');
    }
    checkRoot();
    return addFile(directory, name, bytes);
  }

  async function rename(name: string, newName: string) {
    const { file } = resolve(name);
    const draft = checkDocument(file);
    if (lstatSync(draft, { throwIfNoEntry: false })) {
      throw new OfficePackageException(OfficeFileError.Conflict, 'Resolve recovery before renaming');
    }
    return renameFile(directory, name, newName);
  }

  async function remove(name: string): Promise<void> {
    const { file } = resolve(name);
    const draft = checkDocument(file);
    await fs.unlink(file);
    await fs.unlink(draft).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  return { resolve, add, list, remove, rename };
}
