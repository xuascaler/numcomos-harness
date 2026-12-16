import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { type Document as XmlDocument, DOMParser, XMLSerializer } from '@xmldom/xmldom';

import { Office, type OfficeEvidence, officeKind, type OfficePreview, type OfficeTarget, Progress, State } from '../contract';
import { OfficeDocument } from '../officeDocument';
import { officeBytes } from './office';
import { atomic, Conflict, type Runs } from './runs';
import { validWorkspacePath, type Workspace } from './workspace';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const validIndex = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

function targetOf(input: unknown): OfficeTarget {
  if (!input || typeof input !== 'object' || !('page' in input) || !validIndex(input.page)) throw new SyntaxError();
  const { page } = input;
  if ('cell' in input && typeof input.cell === 'string' && /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(input.cell)) {
    const column = input.cell.replace(/\d/g, '');
    if ((column.length === 3 && column > 'XFD') || Number(input.cell.slice(column.length)) > 1048576) throw new SyntaxError();
    return { page, cell: input.cell };
  }
  if ('paragraph' in input && 'run' in input && validIndex(input.paragraph) && validIndex(input.run)) {
    return { page, paragraph: input.paragraph, run: input.run };
  }
  throw new SyntaxError();
}

function current(files: Workspace, name: string, revision: string) {
  let data;
  try { data = files.download(name); } catch { throw new Conflict(); }
  if (digest(data) !== revision) throw new Conflict();
  return data;
}

// Resolve addresses against the validated server copy, using the editor's exact
// page order, run indices, shared strings and formula rules.
function selection(files: Workspace, name: string, revision: string, target: OfficeTarget) {
  const kind = officeKind(name);
  if (!kind) throw new SyntaxError();
  const bytes = officeBytes(name, current(files, name, revision));
  try {
    const doc = new OfficeDocument(kind, bytes, {
      parse: xml => new DOMParser({ onError: () => { throw new SyntaxError(); } })
        .parseFromString(xml, 'application/xml') as unknown as Document,
      serialize: xml => new XMLSerializer().serializeToString(xml as unknown as XmlDocument),
    });
    doc.select(target.page);
    if ('cell' in target) {
      if (kind !== Office.sheet) throw new SyntaxError();
      const cell = doc.cell(target.cell);
      if (cell.locked) throw new SyntaxError();
      return { doc, original: cell.value, replace: (value: string) => doc.setCell(target.cell, value) };
    }
    if (kind === Office.sheet) throw new SyntaxError();
    const paragraph = doc.paragraphs()[target.paragraph];
    const text = doc.runs(paragraph)[target.run].textContent;
    return { doc, original: text ?? '', replace: (value: string) => doc.edit(paragraph, target.run, value) };
  } catch { throw new SyntaxError('Invalid Office selection'); }
}

export function officeEdits(db: DatabaseSync, runs: Runs, files: Workspace) {
  function result(id: string): OfficePreview {
    const run = runs.get(id);
    if (!run || run.deleted || run.status !== State.done) throw new Conflict();
    const evidence: OfficeEvidence | undefined = JSON.parse(run.snapshot).evidence;
    if (!evidence) throw new Conflict();
    const original: string = JSON.parse(run.prompt).source;
    const replacement = db.prepare('SELECT text FROM run_events WHERE runId=? AND kind=? ORDER BY seq')
      .all(id, Progress.text).map(row => row.text).join('');
    if (!replacement.trim() || /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(replacement)) {
      throw new SyntaxError('Invalid replacement');
    }
    return { id, original, replacement, evidence };
  }

  async function preview(input: unknown, key: string) {
    if (!input || typeof input !== 'object' || !('name' in input) || !validWorkspacePath(input.name) ||
      !('revision' in input) || typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision) ||
      !('original' in input) || typeof input.original !== 'string' || !input.original.trim() || input.original.length > 12000 ||
      !('instruction' in input) || typeof input.instruction !== 'string' || !input.instruction.trim() ||
      input.instruction.length > 2000 || !('target' in input)) throw new SyntaxError();
    const { name, revision, instruction } = input;
    const target = targetOf(input.target);
    const { original } = selection(files, name, revision, target);
    if (original !== input.original) throw new Conflict();
    const evidence = { name, revision, target, digest: digest(original) };
    const prompt = JSON.stringify({ instruction: instruction.trim(), source: original });
    const run = atomic(db, () => runs.claim({ prompt, evidence, key }));
    runs.launch(run);
    await runs.wait(run.id);
    if (runs.get(run.id)?.status !== State.done) throw new Error('Preview failed');
    current(files, name, revision);
    return result(run.id);
  }

  function apply(input: unknown) {
    if (!input || typeof input !== 'object' || !('id' in input) || typeof input.id !== 'string' ||
      !('revision' in input) || !('replacement' in input)) throw new SyntaxError();
    const { id, evidence, original, replacement } = result(input.id);
    const { name, revision, target } = evidence;
    if (input.revision !== revision || input.replacement !== replacement || original === replacement ||
      db.prepare('SELECT 1 FROM run_events WHERE runId=? AND kind=?').get(id, Progress.applied)) throw new Conflict();
    const edit = selection(files, name, revision, target);
    if (edit.original !== original || digest(edit.original) !== evidence.digest) throw new Conflict();
    edit.replace(replacement);
    const bytes = officeBytes(name, Buffer.from(edit.doc.bytes()));
    current(files, name, revision);
    files.saveOffice(name, bytes, false);
    db.prepare('INSERT INTO run_events(runId,at,kind,text) VALUES(?,?,?,?)')
      .run(id, Date.now(), Progress.applied, JSON.stringify({ revision: digest(bytes), digest: digest(replacement) }));
    return bytes;
  }
  return { preview, apply };
}
