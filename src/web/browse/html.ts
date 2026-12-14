import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, extname, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowserContext, Route } from 'playwright-core';

import { createDshHtmlRenderProvider } from '../../main/libs/dsh/dshHtmlRenderTool';
import type { HtmlRenderItemResult, HtmlRenderJob } from '../../main/libs/htmlOffscreenRenderer';
import { HTML_RENDER_LIMITS as Limits, HtmlRenderFormat } from '../../shared/dshEngine/hostConstants';
import { parentFolder, safeDirectory, safeFilePath, safeOutputPath } from '../workspaces/paths';
import { createContextPool } from './chromium';

const DOCUMENT = 'https://render.invalid/index.html';
const CSP = "default-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; base-uri 'none'; form-action 'none'";
const mime = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.css': 'text/css', '.js': 'text/javascript',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
}));

const localPath = (root: string, file: string) => relative(root, file).split(sep).join('/');

function localResources(file: string) {
  let remaining = 48 * 1024 * 1024;
  let first = true;
  return async (route: Route) => {
    const request = route.request();
    try {
      const url = new URL(request.url());
      const document = first && url.href === DOCUMENT && request.isNavigationRequest();
      first = false;
      if (url.origin !== new URL(DOCUMENT).origin || (!document && request.isNavigationRequest())) throw new Error();
      const name = decodeURIComponent(url.pathname.slice(1));
      const contentType = document ? 'text/html; charset=utf-8' : mime.get(extname(name).toLowerCase());
      if (!contentType) throw new Error();
      const location = document ? file : safeFilePath(dirname(file), name);
      remaining -= lstatSync(location).size;
      if (remaining < 0) throw new Error();
      await route.fulfill({
        body: readFileSync(location), contentType,
        headers: { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' },
      });
    } catch { await route.abort('blockedbyclient').catch(() => {}); }
  };
}

async function capture(context: BrowserContext, job: HtmlRenderJob, file: string, signal: AbortSignal) {
  await context.route('**/*', localResources(file));
  const page = await context.newPage();
  await page.setViewportSize({ width: job.width, height: job.height });
  await page.goto(DOCUMENT, { waitUntil: 'load', timeout: 12_000 });
  await page.evaluate(async () => {
    await Promise.race([document.fonts.ready, new Promise<void>(done => setTimeout(done, 2000))]);
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  if (job.waitMs) await delay(job.waitMs, undefined, { signal });
  const height = job.fullPage
    ? Math.min(Limits.MaxDimension * 3, Math.max(job.height, await page.evaluate(() =>
      Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0))))
    : job.height;
  if (height !== job.height) {
    await page.setViewportSize({ width: job.width, height });
    await delay(40, undefined, { signal });
  }
  if (page.url() !== DOCUMENT) throw new Error('The document navigated during capture.');
  const bytes = await page.screenshot({
    type: job.format, quality: job.format === HtmlRenderFormat.Jpeg ? job.quality : undefined,
  });
  return { height, bytes };
}

// The desktop parser accepts the OS temp directory as well. The web service
// narrows both paths to the bound workspace, including canonical ancestors.
export function htmlProvider(cwd: string) {
  return createDshHtmlRenderProvider({
    resolveAllowedRoots: () => [cwd],
    async render(jobs, requestSignal) {
      const root = realpathSync(cwd);
      const timer = AbortSignal.timeout(Limits.DefaultTimeoutMs);
      const signal = requestSignal ? AbortSignal.any([timer, requestSignal]) : timer;
      const results: HtmlRenderItemResult[] = [];
      // Explicitly refuse every socket, including redirects and background
      // traffic. A fresh browser context per document has no session cookies.
      const pool = createContextPool(() => false);
      try {
        for (const job of jobs) {
          signal.throwIfAborted();
          const file = safeFilePath(root, localPath(root, job.htmlPath));
          const target = localPath(root, job.outputPath);
          safeDirectory(root, parentFolder(target), true);
          const context = await pool.createContext();
          const close = () => { void context.close().catch(() => {}); };
          signal.addEventListener('abort', close, { once: true });
          try {
            signal.throwIfAborted();
            const { height, bytes } = await capture(context, job, file, signal);
            signal.throwIfAborted();
            await writeFile(safeOutputPath(root, target), bytes, { flag: 'wx', mode: 0o600 });
            results.push({ htmlPath: file, outputPath: job.outputPath, width: job.width, height, format: job.format, bytes: bytes.length });
          } finally {
            signal.removeEventListener('abort', close);
            await context.close().catch(() => {});
          }
        }
        return results;
      } finally { await pool.close(); }
    },
  });
}
