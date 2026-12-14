import { existsSync } from 'node:fs';

import { type BrowserContext, chromium, type LaunchOptions, type Page } from 'playwright-core';

import type { WebSearchPage } from '../../main/libs/webSearchHost';
import { browserNetwork } from './network';

type ContextFactory = () => Promise<BrowserContext>;

// No CDP, executable path supplied by the client, persistent profile, extensions
// or inherited model credentials. Chromium's own OS sandbox stays enabled.
async function launch(allowed: (url: string) => boolean) {
  const network = await browserNetwork(allowed);
  const env: Record<string, string> = {};
  for (const key of ['HOME', 'LANG', 'PATH', 'TMPDIR', 'SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const options: LaunchOptions = {
    env, headless: true, chromiumSandbox: true, timeout: 15_000, proxy: network.proxy,
    args: [
      '--disable-background-networking', '--disable-quic', '--mute-audio',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  };
  const candidates: LaunchOptions[] = [{ channel: 'chrome' }, { channel: 'msedge' }, { channel: 'chromium' }];
  if (process.platform === 'linux' && existsSync('/usr/bin/chromium')) candidates.push({ executablePath: '/usr/bin/chromium' });
  for (const candidate of candidates) {
    const browser = await chromium.launch({ ...options, ...candidate }).catch((): null => null);
    if (browser) {
      browser.once('disconnected', network.close);
      return browser;
    }
  }
  network.close();
  throw new Error('Unable to launch Chrome, Edge or Chromium in sandboxed headless mode.');
}

export function createContextPool(allowed: (url: string) => boolean) {
  let running: ReturnType<typeof launch> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  async function close() {
    clearTimeout(timeout);
    const task = running;
    running = undefined;
    const browser = await task?.catch((): undefined => undefined);
    await browser?.close();
  }
  async function createContext() {
    clearTimeout(timeout);
    if (!running) {
      const task = running = launch(allowed);
      const forget = () => { if (running === task) running = undefined; };
      void task.then(browser => browser.once('disconnected', forget), forget);
    }
    const browser = await running;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 }, acceptDownloads: false, serviceWorkers: 'block',
    });
    context.once('close', () => {
      if (!browser.isConnected() || browser.contexts().length) return;
      timeout = setTimeout(() => {
        if (browser.isConnected() && !browser.contexts().length) void close().catch(() => {});
      }, 60_000);
      timeout.unref();
    });
    return context;
  }
  return { createContext, close };
}

/** Keeps the original Google/Bing extraction, fallback, cancellation and cooldown in WebSearchHost. */
export function searchPage(createContext: ContextFactory): WebSearchPage {
  let page: Page | undefined;
  let destroyed = false;
  const context = createContext();
  const ready = context.then(async ctx => {
    const current = page = await ctx.newPage();
    current.on('popup', popup => { void popup.close().catch(() => {}); });
    return current;
  });
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    void context.then(ctx => ctx.close()).catch(() => {});
  };
  void ready.catch(destroy);
  return {
    async navigate(url, timeout) {
      await (await ready).goto(url, { timeout, waitUntil: 'domcontentloaded' });
    },
    async evaluate<T>(script: string, timeout: number) {
      const current = await ready;
      const signal = AbortSignal.timeout(timeout);
      const cancel = () => destroy();
      signal.addEventListener('abort', cancel, { once: true });
      try { return await current.evaluate<T>(script); }
      finally { signal.removeEventListener('abort', cancel); }
    },
    isDestroyed: () => destroyed || !!page?.isClosed(),
    url: () => page?.url() ?? '',
    destroy,
  };
}
