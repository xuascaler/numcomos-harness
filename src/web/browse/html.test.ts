import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { DSH_HTML_RENDER_TOOL } from '../../shared/dshEngine/hostConstants';
import { htmlProvider } from './html';

let root: string;
let cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'web-render-'));
  cwd = mkdtempSync(join(root, 'workspace-'));
  writeFileSync(join(root, 'outside.html'), 'private');
  writeFileSync(join(cwd, 'page.html'), '<link rel="stylesheet" href="page.css"><img src="https://blocked.invalid/image.png"><p>Hello</p>');
  writeFileSync(join(cwd, 'page.css'), 'body { margin: 0; min-height: 255px }');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const render = (htmlPath: string, outputPath: string) => htmlProvider(cwd).execute(DSH_HTML_RENDER_TOOL, {
  htmlPath, outputPath, width: 180, height: 100, fullPage: true,
}, { agentId: 'main', coworkSessionId: 'session' });

test('does not inherit the desktop exception for unrelated temporary paths', async () => {
  symlinkSync(join(root, 'outside.html'), join(cwd, 'link.html'));
  await expect(render('link.html', 'out.png')).rejects.toThrow();
  await expect(render('../outside.html', 'out.png')).rejects.toThrow();
  await expect(render('page.html', '../outside.png')).rejects.toThrow();
});

test.runIf(process.env.LOBSTER_WEB_BROWSER_TEST === '1')('captures an offline local page with workspace CSS and blocks external images', async () => {
  expect(await render('page.html', 'pictures/view.png')).toMatchObject({
    count: 1, results: [{ width: 180, height: 255, format: 'png' }],
  });
  expect(readFileSync(join(cwd, 'pictures/view.png')).subarray(1, 4).toString()).toBe('PNG');
}, 30_000);
