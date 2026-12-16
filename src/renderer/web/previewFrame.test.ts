import { describe, expect, test } from 'vitest';

import { PreviewFrame, previewFrameResponse } from './previewFrame';

const scope = new URL(PreviewFrame.Directory, 'http://127.0.0.1:5180/assets/worker.js').href;
const request = { method: 'GET', destination: 'iframe', url: scope + PreviewFrame.Page } as const;

describe('interactive workspace file preview', () => {
  test('only serves the fixed frame at its exact scoped path', () => {
    for (const other of [
      { ...request, destination: 'document' as const },
      { ...request, destination: 'script' as const },
      { ...request, method: 'POST' },
      { ...request, url: request.url + '?file=report.html' },
      { ...request, url: new URL('/api/files/download', scope).href },
    ]) expect(previewFrameResponse(other, scope)).toBeUndefined();
  });

  test('keeps both the preview shell and the dashboard isolated from the app', async () => {
    const response = previewFrameResponse(request, scope)!;
    const policy = response.headers.get('Content-Security-Policy')?.split('; ');
    expect(policy).toContain('sandbox allow-scripts');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("script-src 'unsafe-inline'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain(PreviewFrame.Ready);
  });
});

test.runIf(process.env.LOBSTER_WEB_BROWSER_TEST === '1')('renders a scripted table only inside the sandbox', async () => {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
  try {
    const page = await browser.newPage();
    const shell = previewFrameResponse(request, scope)!;
    const { build } = await import('esbuild');
    const bundle = await build({
      entryPoints: ['src/renderer/web/advancedPreview.ts'], bundle: true, write: false,
      platform: 'browser', format: 'iife', globalName: 'preview',
    });
    const origin = new URL(scope).origin;
    const unexpected: string[] = [];
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
      if (url === request.url) return route.fulfill({ headers: Object.fromEntries(shell.headers), body: frameBody });
      unexpected.push(url);
      return route.abort();
    });
    const frameBody = await shell.text();
    await page.goto(origin);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const staticHtml = await page.evaluate(async ({ url, ready }) => {
      const { previewHtml } = (window as unknown as { preview: typeof import('./advancedPreview') }).preview;
      const source = '<table><tbody></tbody></table><button>Filter</button><script>'
        + 'const rows=document.querySelector("tbody");rows.innerHTML="<tr><td>12</td></tr>";'
        + 'document.querySelector("button").onclick=()=>rows.replaceChildren();'
        + 'fetch("/api/files/list").catch(()=>{});</script>';
      const result = await previewHtml(source, 'data.html', async () => { throw new Error(); });
      const frame = document.createElement('iframe');
      window.addEventListener('message', event => {
        if (event.source === frame.contentWindow && event.data === ready && event.origin === 'null') {
          event.ports[0].postMessage(result.interactiveHtml);
        }
      });
      frame.src = url;
      document.body.append(frame);
      return result.html;
    }, { url: request.url, ready: PreviewFrame.Ready });
    expect(staticHtml).not.toContain('<script');
    const nested = page.frameLocator('iframe').frameLocator('iframe');
    expect(await nested.locator('td').innerText({ timeout: 5000 })).toBe('12');
    await nested.locator('button').click();
    expect(await nested.locator('tr').count()).toBe(0);
    expect(unexpected).toEqual([]);
  } finally {
    await browser.close();
  }
});
