import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { OfficePackageException } from '../../../src/main/office/core/officeZip';
import { inspectSheetPackage } from '../../../src/main/office/sheet/sheetPackage';
import { inspectSlidesPackage } from '../../../src/main/office/slides/slidesPackage';
import { inspectWordPackage } from '../../../src/main/office/word/wordPackage';
import { OfficeFileError } from '../../../src/shared/office/core/officeFile';
import { EditorAction, Office, officeKind } from '../contract';
import { officeBytes } from './office';
import type { Workspace } from './workspace';

const inspect = { [Office.word]: inspectWordPackage, [Office.sheet]: inspectSheetPackage, [Office.slides]: inspectSlidesPackage };
const version = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fail = (code: OfficeFileError) => ({ success: false, code });
const ok = (value: unknown) => ({ success: true, value });

// A draft is scoped to one runtime database, browser tab and relative file name.
// Keep it separate from the workspace so the agent never sees uncommitted edits.
export function officeEditor(db: DatabaseSync, files: Workspace) {
  db.exec(`CREATE TABLE IF NOT EXISTS editor_drafts (
    tab TEXT, name TEXT, baseVersion TEXT NOT NULL, revision INTEGER NOT NULL,
    data BLOB NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(tab,name))`);
  const expire = () => db.prepare('DELETE FROM editor_drafts WHERE touched<?').run(Date.now() - 86400000);
  expire();
  return (params: URLSearchParams, data: Buffer) => {
    const tab = params.get('tab') ?? '';
    const name = params.get('name') ?? '';
    const action = params.get('action');
    const kind = officeKind(name);
    if (!kind || !/^[a-f0-9-]{36}$/.test(tab)) throw new SyntaxError();
    const clear = () => db.prepare('DELETE FROM editor_drafts WHERE tab=? AND name=?').run(tab, name);
    try {
      if (action === EditorAction.discard) {
        clear();
        return ok(null);
      }
      if (action === EditorAction.create) {
        const file = files.upload(name, officeBytes(name));
        return ok({ filePath: name.slice(0, name.lastIndexOf('/') + 1) + file });
      }
      const bytes = officeBytes(name, files.download(name));
      const info = inspect[kind](bytes);
      const current = version(bytes);
      if (action === EditorAction.open || action === EditorAction.read) {
        expire();
        const draft = action === EditorAction.open && db.prepare(
          'SELECT baseVersion,revision,data FROM editor_drafts WHERE tab=? AND name=?').get(tab, name);
        return ok({ ...info, filePath: name, version: current, bytes: bytes.toString('base64'),
          ...(draft && { recovery: { baseVersion: draft.baseVersion, revision: draft.revision,
            bytes: Buffer.from(draft.data as Uint8Array).toString('base64') } }) });
      }
      const revision = Number(params.get('revision'));
      if (!Number.isSafeInteger(revision) || revision < 0 || !params.has('revision')) throw new SyntaxError();
      if (info.readOnly.length) return fail(OfficeFileError.Forbidden);
      const base = params.get('baseVersion') ?? '';
      if (base !== current) return fail(OfficeFileError.Conflict);
      const edited = officeBytes(name, data);
      if (inspect[kind](edited).readOnly.length) return fail(OfficeFileError.Unsupported);
      if (action === EditorAction.checkpoint) {
        expire();
        const usage = db.prepare('SELECT sum(length(data)) AS n FROM editor_drafts WHERE NOT (tab=? AND name=?)').get(tab, name);
        if (Number(usage?.n) + edited.length > 32 * 1024 * 1024) return fail(OfficeFileError.TooLarge);
        db.prepare(`INSERT INTO editor_drafts VALUES(?,?,?,?,?,?) ON CONFLICT(tab,name) DO UPDATE SET
          baseVersion=excluded.baseVersion,revision=excluded.revision,data=excluded.data,touched=excluded.touched
          WHERE editor_drafts.baseVersion<>excluded.baseVersion OR editor_drafts.revision<=excluded.revision`)
          .run(tab, name, base, revision, edited, Date.now());
        return ok(null);
      }
      if (action !== EditorAction.save) throw new SyntaxError();
      files.saveOffice(name, edited, false);
      db.prepare('DELETE FROM editor_drafts WHERE tab=? AND name=? AND revision<=?').run(tab, name, revision);
      return ok({ version: version(edited) });
    } catch (error) {
      if (error instanceof OfficePackageException) return fail(error.code);
      if (error instanceof SyntaxError) return fail(OfficeFileError.InvalidFile);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(OfficeFileError.Conflict);
      throw error;
    }
  };
}
