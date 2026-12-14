import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { makeSheetFixture } from '../../../tests/fixtures/sheet';
import { makeSlidesFixture } from '../../../tests/fixtures/slides';
import { makeWordFixture } from '../../../tests/fixtures/word';
import { buildBlankSheetBytes, buildBlankWordBytes } from '../../main/office/blankDocuments';
import { OfficeFileError } from '../../shared/office/core/officeFile';
import { SHEET_PACKAGE_LIMITS } from '../../shared/office/sheet/sheetFile';
import { createOfficeApi } from './api';
import { OfficeRoute } from './constants';

let root: string;
let office: ReturnType<typeof createOfficeApi>;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lobster-web-office-'));
  office = createOfficeApi(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function call(route: OfficeRoute, query: Record<string, string> = {}, bytes?: Uint8Array) {
  const method = route === OfficeRoute.Download || route === OfficeRoute.List ? 'GET' : 'POST';
  return office(new Request('http://localhost' + route + '?' + new URLSearchParams(query), {
    method, body: bytes && new Uint8Array(bytes),
  }));
}

async function value(route: OfficeRoute, query: Record<string, string> = {}, bytes?: Uint8Array) {
  const response = await call(route, query, bytes);
  const result = await response.json();
  expect(result).toMatchObject({ success: true });
  return result.value;
}

async function checkError(response: Promise<Response>, code: OfficeFileError, status: number) {
  const result = await response;
  expect(result.status).toBe(status);
  expect(await result.json()).toEqual({ success: false, code });
}

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

describe.each([
  { filePath: '已编辑.docx', edited: () => makeWordFixture('原件的修改') },
  { filePath: '已编辑.xlsx', edited: () => makeSheetFixture() },
  { filePath: '已编辑.pptx', edited: () => makeSlidesFixture() },
])('browser file bridge for $filePath', ({ filePath, edited }) => {
  test('opens a blank document, recovers a draft, saves and downloads the original OOXML bytes', async () => {
    const file = { filePath };
    expect(await value(OfficeRoute.Create, file)).toEqual(file);
    const opened = await value(OfficeRoute.Open, file);
    expect(opened).toMatchObject({ filePath, readOnly: [] });
    expect(hash(Buffer.from(opened.bytes, 'base64'))).toBe(opened.version);
    expect(JSON.stringify(opened)).not.toContain(root);

    const bytes = await edited();
    const write = { baseVersion: opened.version, sessionId: opened.sessionId, revision: '1' };
    await value(OfficeRoute.Checkpoint, write, bytes);
    expect(hash(await fs.readFile(path.join(root, filePath)))).toBe(opened.version);
    await value(OfficeRoute.Release, { sessionId: opened.sessionId });
    await checkError(call(OfficeRoute.Read, { sessionId: opened.sessionId }), OfficeFileError.Forbidden, 403);

    office = createOfficeApi(root);
    const recovered = await value(OfficeRoute.Open, file);
    expect(recovered.recovery).toEqual({ revision: 1, baseVersion: opened.version, bytes: Buffer.from(bytes).toString('base64') });
    const session = { sessionId: recovered.sessionId };
    const saved = await value(OfficeRoute.Save, { ...write, ...session }, bytes);
    expect(saved.version).toBe(hash(bytes));
    expect((await value(OfficeRoute.Read, session)).version).toBe(saved.version);
    const download = await call(OfficeRoute.Download, file);
    expect(download.headers.get('content-disposition')).toContain(encodeURIComponent(filePath));
    expect(hash(new Uint8Array(await download.arrayBuffer()))).toBe(saved.version);

    const copy = await value(OfficeRoute.Upload, file, bytes);
    expect(copy.filePath).not.toBe(filePath);
    expect(await value(OfficeRoute.List)).toHaveLength(2);
    await value(OfficeRoute.Release, session);
    await value(OfficeRoute.Delete, file);
    expect(await value(OfficeRoute.List)).toMatchObject([{ filePath: copy.filePath, size: bytes.length }]);
  });
});

test('tab handles are independent, reject stale saves, protect active documents and release abandoned tabs', async () => {
  const file = { filePath: '方案.docx' };
  await value(OfficeRoute.Create, file);
  const first = await value(OfficeRoute.Open, file);
  const second = await value(OfficeRoute.Open, file);
  expect(first.sessionId).not.toBe(second.sessionId);
  const version = { baseVersion: first.version, revision: '1' };
  const one = { sessionId: first.sessionId };
  const two = { sessionId: second.sessionId };
  const bytes = await makeWordFixture('第一页');
  await value(OfficeRoute.Save, { ...one, ...version }, bytes);
  await checkError(call(OfficeRoute.Save, { ...two, ...version }, await makeWordFixture('第二页')), OfficeFileError.Conflict, 409);
  expect(hash(await fs.readFile(path.join(root, file.filePath)))).toBe(hash(bytes));
  await value(OfficeRoute.DiscardDraft, two);
  await value(OfficeRoute.Release, one);
  await value(OfficeRoute.KeepAlive, two);
  await checkError(call(OfficeRoute.Delete, file), OfficeFileError.InUse, 423);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60_000);
  await value(OfficeRoute.Delete, file);
  await checkError(call(OfficeRoute.Read, two), OfficeFileError.Forbidden, 403);
});

test('refuses bad containers, mismatched extensions, DTDs and oversized request declarations', async () => {
  const file = { filePath: 'invalid.xlsx' };
  await checkError(call(OfficeRoute.Upload, file, buildBlankWordBytes()), OfficeFileError.InvalidFile, 400);
  await checkError(call(OfficeRoute.Upload, file, new Uint8Array([0, 1])), OfficeFileError.InvalidFile, 400);
  const parts = unzipSync(buildBlankSheetBytes());
  parts['xl/invalid.xml'] = strToU8('<!DOCTYPE root><root/>');
  await checkError(call(OfficeRoute.Upload, file, zipSync(parts)), OfficeFileError.Unsupported, 415);
  await checkError(office(new Request('http://localhost' + OfficeRoute.Upload + '?filePath=invalid.xlsx', {
    method: 'POST', headers: { 'content-length': String(SHEET_PACKAGE_LIMITS.maxFileBytes + 1) },
  })), OfficeFileError.TooLarge, 413);
  expect(await value(OfficeRoute.List)).toEqual([]);
});

test('rejects traversal, file links, linked drafts and changes in path after opening', async () => {
  const bytes = buildBlankWordBytes();
  const file = { filePath: 'example.docx' };
  for (const name of ['../example.docx', '.hidden.docx', '/etc/example.docx', 'C:\\test.docx', 'a/../b.docx', 'file.xml']) {
    await checkError(call(OfficeRoute.Upload, { filePath: name }, bytes), OfficeFileError.InvalidFile, 400);
  }
  const target = path.join(root, 'nested');
  await fs.mkdir(target);
  const other = path.join(target, file.filePath);
  await fs.writeFile(other, bytes);
  const here = path.join(root, file.filePath);
  await fs.link(other, here);
  expect(await value(OfficeRoute.List)).toEqual([]);
  await checkError(call(OfficeRoute.Download, file), OfficeFileError.Forbidden, 403);
  await fs.unlink(here);
  await value(OfficeRoute.Create, file);
  const opened = await value(OfficeRoute.Open, file);
  await fs.unlink(here);
  await fs.symlink(other, here);
  await checkError(call(OfficeRoute.Read, { sessionId: opened.sessionId }), OfficeFileError.Forbidden, 403);
  await checkError(call(OfficeRoute.Open, file), OfficeFileError.Forbidden, 403);
  await fs.unlink(here);
  await fs.writeFile(here, bytes);
  await fs.symlink(target, path.join(root, '.office-drafts'));
  await checkError(call(OfficeRoute.Open, file), OfficeFileError.Forbidden, 403);
  expect(hash(await fs.readFile(other))).toBe(hash(bytes));
});

test('an admitted read-only workbook cannot be overwritten', async () => {
  const file = { filePath: 'protected.xlsx' };
  await value(OfficeRoute.Upload, file, await makeSheetFixture({ 'xl/pivotTables/pivotTable1.xml': '<pivotTableDefinition/>' }));
  const opened = await value(OfficeRoute.Open, file);
  expect(opened.readOnly.length).toBeGreaterThan(0);
  const write = { baseVersion: opened.version, sessionId: opened.sessionId, revision: '1' };
  await checkError(call(OfficeRoute.Save, write, buildBlankSheetBytes()), OfficeFileError.Forbidden, 403);
});

test('serializes release after save and never restores a deleted draft into a reused name', async () => {
  const file = { filePath: '版本.docx' };
  const [original, copy] = await Promise.all([
    value(OfficeRoute.Create, file), value(OfficeRoute.Upload, file, await makeWordFixture('copy')),
  ]);
  expect(original.filePath).not.toBe(copy.filePath);
  const doc = await value(OfficeRoute.Open, original);
  const session = { sessionId: doc.sessionId };
  const write = { ...session, baseVersion: doc.version, revision: '1' };
  const bytes = await makeWordFixture('final save');
  await Promise.all([value(OfficeRoute.Save, write, bytes), value(OfficeRoute.Release, session)]);
  const reopened = await value(OfficeRoute.Open, original);
  expect(reopened.version).toBe(hash(bytes));
  await value(OfficeRoute.Checkpoint, {
    ...write, sessionId: reopened.sessionId, baseVersion: reopened.version,
  }, await makeWordFixture('old draft'));
  await value(OfficeRoute.Release, { sessionId: reopened.sessionId });
  await value(OfficeRoute.Delete, original);
  await value(OfficeRoute.Create, original);
  const recreated = await value(OfficeRoute.Open, original);
  expect(recreated.recovery).toBeUndefined();
});

test('does not accept another local workspace’s opaque handle or permit deletion by GET', async () => {
  const file = { filePath: 'separate.docx' };
  await value(OfficeRoute.Create, file);
  const doc = await value(OfficeRoute.Open, file);
  const other = createOfficeApi(path.join(root, 'separate-workspace'));
  const read = new Request('http://localhost' + OfficeRoute.Read + '?sessionId=' + doc.sessionId, { method: 'POST' });
  await checkError(other(read), OfficeFileError.Forbidden, 403);
  const remove = new Request('http://localhost' + OfficeRoute.Delete + '?filePath=' + file.filePath);
  await checkError(office(remove), OfficeFileError.InvalidFile, 405);
  expect(await value(OfficeRoute.List)).toHaveLength(1);
});
