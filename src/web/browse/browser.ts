import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { BrowserMcpTool as Tool, isBlockedAgentBrowserUrl } from '../../main/libs/agentBrowserPolicy';
import type { DshBridgeApprovalDecision, DshHostManager, DshHostToolDescriptor } from '../../main/libs/dsh/dshHostManager';
import { ExternalBrowserHost } from '../../main/libs/externalBrowserHost';
import { browserToolDefinitions } from '../../main/libs/lobsterBrowserMcpServer';
import { WebSearchHost } from '../../main/libs/webSearchHost';
import {
  AgentBrowserMcpToolPrefix as prefix,
  BrowserDisplayMode, normalizeBrowserHostnamePolicyList, normalizeBrowserWebAccessConfig,
} from '../../shared/browserWebAccess/constants';
import { DshPermissionPreset as Preset } from '../../shared/dshEngine/hostConstants';
import { AgentError } from '../agent/constants';
import { failure } from '../agent/turn';
import { safeFilePath, safeOutputPath } from '../workspaces/paths';
import { createContextPool, searchPage } from './chromium';

const Method = { Get: 'GET', Post: 'POST' } as const;
const Decision = { Allow: 'allow', Deny: 'deny', Ask: 'ask' } as const;
const READ_TOOLS = new Set<string>([
  Tool.ListPages, Tool.NewPage, Tool.SelectPage, Tool.ClosePage, Tool.NavigatePage, Tool.TakeSnapshot,
  Tool.WaitFor, Tool.ResizePage, Tool.Hover,
]);
const TOOLS = browserToolDefinitions.filter(([name]) => name !== Tool.LoginWithSavedCredential);
const SESSION_TTL = 15 * 60_000;
const ACTION_TIMEOUT = 90_000;
type Dependencies = {
  dataDir: string;
  host: Pick<DshHostManager, 'setWebSearchHandler' | 'syncWebAccessPolicy'>;
  pool?: ReturnType<typeof createContextPool>;
};
type Session = { browser: ExternalBrowserHost; busy: boolean; timer?: NodeJS.Timeout };
type Turn = { id: string; agentId: string; cwd: string; preset: Preset; signal: AbortSignal };

function handles(name: string) {
  return TOOLS.some(([tool]) => name === prefix + tool);
}

function approval(name: string, preset?: Preset): DshBridgeApprovalDecision {
  if (!handles(name)) return { kind: Decision.Deny };
  if (preset === Preset.FullAccess || READ_TOOLS.has(name.slice(prefix.length))) return { kind: Decision.Allow };
  return { kind: preset === Preset.WorkspaceWrite ? Decision.Ask : Decision.Deny };
}

function listDescriptors(): DshHostToolDescriptor[] {
  return TOOLS.map(([tool, properties, description]) => ({
    name: prefix + tool, inputSchema: { type: 'object', properties, additionalProperties: true },
    description: tool === Tool.TakeScreenshot
      ? 'Save a screenshot to a new file in the current working directory. Optionally specify filePath.'
      : description || 'Operate the isolated headless browser for this session. Open a page with new_page first.',
    timeoutMs: ACTION_TIMEOUT, isConcurrencySafe: false,
  }));
}

function relativeFile(cwd: string, value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing file path.');
  return path.relative(cwd, path.resolve(cwd, value)).split(path.sep).join('/');
}

export function createWebBrowser({ dataDir, host, pool: provided }: Dependencies) {
  const db = new Database(path.join(dataDir, 'web-settings.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS web_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const saved = db.prepare("SELECT value FROM web_settings WHERE name='blockedHostnames'").get() as { value: string } | undefined;
  let blocked: string[] = saved ? JSON.parse(saved.value) : [];
  const config = () => normalizeBrowserWebAccessConfig({ displayMode: BrowserDisplayMode.External, blockedHostnames: blocked });
  function policy() {
    const blockedHostnames = [...new Set([
      ...normalizeBrowserHostnamePolicyList(blocked), ...normalizeBrowserHostnamePolicyList(config().blockedHostnames),
    ])];
    return { webFetchEnabled: true, browserSearchEnabled: true, blockedHostnames };
  }
  const allowed = (url: string) => !isBlockedAgentBrowserUrl(url, config());
  const pool = provided ?? createContextPool(allowed);
  const search = new WebSearchHost({
    getPageContext: () => ({ whenReady: async () => {}, isAllowedUrl: allowed }),
    createPage: () => searchPage(pool.createContext),
  });
  host.setWebSearchHandler(({ query, maxResults, signal }) => search.search({ query, maxResults }, signal));

  const sessions = new Map<string, Session>();
  async function release(key: string, entry: Session) {
    if (sessions.get(key) !== entry) return;
    sessions.delete(key);
    clearTimeout(entry.timer);
    await entry.browser.dispose().catch(() => {});
  }

  async function reset() {
    search.dispose();
    await Promise.all([...sessions].map(([key, entry]) => release(key, entry)));
    await pool.close();
  }

  async function handle(request: Request) {
    if (request.method === Method.Post) {
      const data = await request.json().catch((): null => null);
      const entries: unknown = data?.blockedHostnames;
      if (!Array.isArray(entries) || entries.length > 4096 ||
          entries.some(value => typeof value !== 'string' || !value.trim() || value.length > 2048)) {
        return Response.json({ error: AgentError.InvalidInput }, { status: 400 });
      }
      db.prepare("INSERT OR REPLACE INTO web_settings VALUES ('blockedHostnames',?)").run(JSON.stringify(entries));
      blocked = entries;
      // Drop open tunnels, cached pages, and existing cookies on policy changes.
      await Promise.all([reset(), host.syncWebAccessPolicy(policy())]);
    } else if (request.method !== Method.Get) {
      return Response.json({ error: AgentError.InvalidInput }, { status: 405 });
    }
    return Response.json({ blockedHostnames: config().blockedHostnames });
  }

  function open(): Session {
    const browser = new ExternalBrowserHost({
      profilePath: '', getConfig: config, useSystemProxy: () => false, createContext: pool.createContext,
    });
    return { browser, busy: false };
  }

  async function execute(name: string, args: Record<string, unknown>, turn: Turn) {
    if (approval(name, turn.preset).kind === Decision.Deny || turn.signal.aborted) return failure('Browser access denied.');
    const tool = name.slice(prefix.length);
    const key = JSON.stringify([turn.agentId, turn.id]);
    const entry = sessions.get(key) ?? open();
    if (entry.busy) return failure('One browser operation at a time is supported per conversation.');
    clearTimeout(entry.timer);
    sessions.set(key, entry);
    entry.busy = true;
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(ACTION_TIMEOUT)]);
    const cancel = () => { void release(key, entry); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (tool === Tool.UploadFile) {
        args = { ...args, filePath: safeFilePath(turn.cwd, relativeFile(turn.cwd, args.filePath)) };
      }
      const response = await entry.browser.handleToolRequest({ tool, args, signal });
      signal.throwIfAborted();
      if (sessions.get(key) !== entry) return failure('The browser session was closed.');
      if (response.isError || tool !== Tool.TakeScreenshot) return response;
      const { format, imageBase64 } = response.structuredContent ?? {};
      if (typeof imageBase64 !== 'string') return failure('No screenshot returned.');
      const requested = args.filePath || ('screenshot-' + randomUUID() + '.' + format);
      const file = safeOutputPath(turn.cwd, relativeFile(turn.cwd, requested));
      await writeFile(file, Buffer.from(imageBase64, 'base64'), { flag: 'wx', mode: 0o600 });
      return { content: [{ type: 'text', text: 'Screenshot saved: ' + file }] };
    } catch {
      return failure(signal.aborted ? 'Browser action cancelled.' : 'Check the workspace file path. Screenshots require a new filename.');
    } finally {
      signal.removeEventListener('abort', cancel);
      entry.busy = false;
      if (sessions.get(key) === entry) {
        entry.timer = setTimeout(cancel, SESSION_TTL);
        entry.timer.unref();
      }
    }
  }

  async function close() {
    host.setWebSearchHandler(null);
    db.close();
    await reset();
  }
  return { listDescriptors, policy, handles, approval, execute, handle, close };
}
