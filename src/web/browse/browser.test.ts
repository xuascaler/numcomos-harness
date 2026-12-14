import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { BrowserMcpTool as Tool } from '../../main/libs/agentBrowserPolicy';
import type { DshBridgeWebSearchHandler } from '../../main/libs/dsh/dshHostManager';
import { AgentBrowserMcpToolPrefix as prefix } from '../../shared/browserWebAccess/constants';
import { DshPermissionPreset as Preset } from '../../shared/dshEngine/hostConstants';
import { createWebBrowser } from './browser';
import { createContextPool } from './chromium';
import { BROWSER_CONFIG_ROUTE } from './constants';
import { publicAddress, resolveTarget } from './network';

const dirs: string[] = [];
const running = new Set<ReturnType<typeof createWebBrowser>>();
const directory = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'web-browse-'));
  dirs.push(dir);
  return dir;
};
const settings = (blockedHostnames: unknown) => new Request('http://localhost' + BROWSER_CONFIG_ROUTE, {
  method: 'POST', body: JSON.stringify({ blockedHostnames, cdpUrl: 'http://localhost:9222', executablePath: 'bad' }),
});
const turn = (cwd: string, preset: Preset = Preset.WorkspaceWrite) => ({
  id: 'example', agentId: 'main', cwd, preset, signal: new AbortController().signal,
});

function fixture(dataDir: string, pool?: ReturnType<typeof createContextPool>) {
  let handler: DshBridgeWebSearchHandler | null = null;
  const host = {
    setWebSearchHandler: (value: DshBridgeWebSearchHandler | null) => { handler = value; },
    syncWebAccessPolicy: vi.fn(async () => ({})),
  };
  const browser = createWebBrowser({ dataDir, host, pool });
  running.add(browser);
  return { browser, host, search: () => handler!({ query: 'fixture' }) };
}
afterEach(async () => {
  await Promise.all([...running].map(browser => browser.close()));
  running.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('local web browser', () => {
  test('only exposes original browser tools without saved-password access', () => {
    const { browser } = fixture(directory());
    expect(browser.listDescriptors().map(tool => tool.name)).toEqual(
      Object.values(Tool).filter(name => name !== Tool.LoginWithSavedCredential).map(name => prefix + name),
    );
    expect(browser.handles(prefix + Tool.LoginWithSavedCredential)).toBe(false);
    expect(browser.approval(prefix + Tool.NewPage, Preset.ReadOnly).kind).toBe('allow');
    for (const name of [Tool.Click, Tool.UploadFile, Tool.EvaluateScript, Tool.TakeScreenshot]) {
      expect(browser.approval(prefix + name, Preset.ReadOnly).kind).toBe('deny');
      expect(browser.approval(prefix + name, Preset.WorkspaceWrite).kind).toBe('ask');
      expect(browser.approval(prefix + name, Preset.FullAccess).kind).toBe('allow');
    }
  });

  test('shares and persists desktop hostname policy, excluding local executable and CDP settings', async () => {
    const dataDir = directory();
    const { browser, host } = fixture(dataDir);
    expect((await browser.handle(settings([42]))).status).toBe(400);
    const saved = await browser.handle(settings(['example.com', '*.denied.org']));
    expect(await saved.json()).toEqual({ blockedHostnames: ['https://www.example.com', '*.denied.org'] });
    expect(host.syncWebAccessPolicy).toHaveBeenCalledWith({
      webFetchEnabled: true, browserSearchEnabled: true,
      blockedHostnames: ['example.com', '*.denied.org', 'www.example.com'],
    });
    const policy = browser.policy();
    await browser.close();
    running.delete(browser);
    expect(fixture(dataDir).browser.policy()).toEqual(policy);
  });

  test('rejects read-only edits, cancelled actions and unsafe uploads before starting Chromium', async () => {
    const cwd = directory();
    const pool = { createContext: vi.fn(), close: vi.fn() };
    const { browser } = fixture(cwd, pool);
    writeFileSync(path.join(cwd, 'private.txt'), 'private');
    symlinkSync('private.txt', path.join(cwd, 'link.txt'));
    for (const filePath of ['link.txt', '../elsewhere.txt', '.private', cwd]) {
      expect((await browser.execute(prefix + Tool.UploadFile, { filePath }, turn(cwd))).isError).toBe(true);
    }
    expect((await browser.execute(prefix + Tool.Click, {}, turn(cwd, Preset.ReadOnly))).isError).toBe(true);
    const stopped = { ...turn(cwd), signal: AbortSignal.abort() };
    expect((await browser.execute(prefix + Tool.ListPages, {}, stopped)).isError).toBe(true);
    expect(pool.createContext).not.toHaveBeenCalled();
  });

  test('rejects non-public addresses and mixed DNS answers before connecting', async () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.0.0.1', '100.65.1.1', 'fe80::a',
      '192.168.1.1', '172.31.1.1', '169.254.169.254', 'fc00::1', '64:ff9b::7f00:1', '0.0.0.0']) {
      expect(publicAddress(ip)).toBe(false);
    }
    expect(publicAddress('8.8.8.8')).toBe(true);
    expect(publicAddress('2606:4700:4700::1111')).toBe(true);
    const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    for (const url of ['http://localhost', 'http://user:pw@fixture.invalid', 'http://localhost./', 'http://2130706433']) {
      await expect(resolveTarget(new URL(url), () => true, resolve)).rejects.toThrow();
    }
    expect(resolve).not.toHaveBeenCalled();
    await expect(resolveTarget(new URL('https://fixture.invalid'), () => true, resolve)).rejects.toThrow();
  });

  // Explicit opt-in for machines with an installed Chrome/Edge. No upstream
  // requests are possible: the proxy rejects every connection and pages are fulfilled in memory.
  test.runIf(process.env.LOBSTER_WEB_BROWSER_TEST === '1')('isolates conversations and drives the original tools and search parser in Chromium', async () => {
    const cwd = directory();
    const pool = createContextPool(() => false);
    const { browser, search } = fixture(cwd, {
      close: pool.close,
      createContext: async () => {
        const context = await pool.createContext();
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.hostname === 'unreachable.invalid') return route.continue();
          const body = url.hostname === 'www.google.com'
            ? '<div id="search"><div class="g"><a href="https://result.invalid"><h3>Reference</h3></a></div></div>'
            : '<button onclick="this.textContent=123">Press</button><input type="file" />';
          return route.fulfill({ contentType: 'text/html', body });
        });
        return context;
      },
    });
    const current = turn(cwd, Preset.FullAccess);
    const run = async (name: string, args: Record<string, unknown> = {}, context = current) => {
      const response = await browser.execute(prefix + name, args, context);
      const text = String(response.content[0].text);
      if (response.isError) throw new Error(text);
      return text;
    };
    await run(Tool.NewPage, { url: 'https://fixture.invalid/' });
    const tree = await run(Tool.TakeSnapshot);
    expect(tree).toContain('Press');
    const uid = tree.match(/"Press".*ref=([a-z0-9]+)/i)?.[1];
    expect(uid).toBeTruthy();
    await run(Tool.Click, { uid });
    expect(await run(Tool.TakeSnapshot)).toContain('123');
    const upload = tree.split('\n').find(line => line.includes('button') && !line.includes('"Press"'));
    writeFileSync(path.join(cwd, 'example.txt'), 'fixture');
    await run(Tool.UploadFile, { filePath: 'example.txt', uid: upload?.match(/ref=([a-z0-9]+)/i)?.[1] });
    expect(await run(Tool.EvaluateScript, { function: '() => document.querySelector("input").files[0].name' })).toContain('example.txt');
    await run(Tool.TakeScreenshot, { filePath: 'fixture.png' });
    expect(readFileSync(path.join(cwd, 'fixture.png')).subarray(1, 4).toString()).toBe('PNG');
    await expect(run(Tool.TakeScreenshot, { filePath: 'fixture.png' })).rejects.toThrow();
    await expect(run(Tool.TakeScreenshot, { filePath: '../bad.png' })).rejects.toThrow();
    expect(existsSync(path.join(cwd, '../bad.png'))).toBe(false);
    expect(await run(Tool.ListPages, {}, { ...current, agentId: 'other' })).not.toContain('fixture.invalid');
    expect(await run(Tool.ListPages, {}, { ...current, id: 'other' })).not.toContain('fixture.invalid');
    expect((await search()).sources).toMatchObject([{ title: 'Reference' }]);
    await expect(run(Tool.NewPage, { url: 'https://unreachable.invalid/' })).rejects.toThrow();
    await browser.handle(settings(['fixture.invalid']));
    await expect(run(Tool.NewPage, { url: 'https://fixture.invalid/' })).rejects.toThrow(/blocked/);
  }, 60_000);
});
