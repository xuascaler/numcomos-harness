import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, zipSync } from 'fflate';
import { create } from 'tar';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { SkillError } from '../../shared/localWeb/skillConstants';
import { stageSkills } from './skillArchive';
import { publicSkillPackage } from './skillPackages';

const signal = new AbortController().signal;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'offline-package-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function registry(withLink = false) {
  const dir = join(root, 'package');
  mkdirSync(dir);
  writeFileSync(join(dir, 'SKILL.md'), '# Test');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { install: 'exit 1' } }));
  if (withLink) symlinkSync('SKILL.md', join(dir, 'link'));
  const file = join(root, 'fixture.tgz');
  create({ cwd: root, gzip: true, sync: true, file }, ['package']);
  const archive = readFileSync(file);
  const metadata = {
    name: '@scope/notes', version: '1.0.0',
    dist: {
      tarball: 'https://registry.npmjs.org/@scope/notes/-/notes-1.0.0.tgz',
      integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64'),
    },
  };
  const download = vi.fn(async (url: string) =>
    url === metadata.dist.tarball ? archive : Buffer.from(JSON.stringify(metadata)));
  return { metadata, download };
}

test('stages a scoped npm package without running scripts and requires explicit review', async () => {
  const { download } = registry();
  const archive = await publicSkillPackage('@scope/notes@1.0.0', signal, download);
  expect(download.mock.calls[0][0]).toBe('https://registry.npmjs.org/%40scope%2Fnotes/1.0.0');
  const staged = stageSkills(root, archive!);
  expect(staged.alwaysReview).toBe(true);
  expect(readFileSync(join(staged.roots[0], 'SKILL.md'), 'utf8')).toBe('# Test');
  expect(staged.roots[0]).toMatch(/notes$/);
});

test('refuses npm links, modified tarballs and non-registry hosts', async () => {
  const { metadata, download } = registry(true);
  await expect(publicSkillPackage('@scope/notes', signal, download)).rejects.toThrow(SkillError.Invalid);
  metadata.dist.integrity = 'sha512-wrong';
  await expect(publicSkillPackage('@scope/notes', signal, download)).rejects.toThrow(SkillError.Invalid);
  metadata.dist.tarball = 'https://other.invalid/notes.tgz';
  download.mockClear();
  await expect(publicSkillPackage('@scope/notes', signal, download)).rejects.toThrow(SkillError.Invalid);
  expect(download).toHaveBeenCalledTimes(1);
});

test('uses only the normalized public ClawHub slug and stages the reviewed ZIP', async () => {
  const download = vi.fn(async (_url: string) => Buffer.from(zipSync({ 'SKILL.md': strToU8('# Sample') })));
  const archive = await publicSkillPackage('https://clawhub.ai/skills/owner/notes', signal, download);
  expect(download.mock.calls[0][0]).toBe('https://clawhub.ai/api/v1/download?slug=notes');
  expect(stageSkills(root, archive!).alwaysReview).toBe(true);
  await expect(publicSkillPackage('https://clawhub.ai/skills/a%2fb', signal, download)).rejects.toThrow();
  expect(await publicSkillPackage('owner/repo', signal, download)).toBeUndefined();
  expect(download).toHaveBeenCalledTimes(1);
});
