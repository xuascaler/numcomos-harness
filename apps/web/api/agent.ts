import { join } from 'node:path';

import { DshHostManager, type DshHostMcpServerSpec } from '../../../src/main/libs/dsh/dshHostManager';
import { DshMcpTransport, DshOpsAction, DshPermissionPreset } from '../../../src/shared/dshEngine/hostConstants';
import { Tool, Workspace } from './workspace';

const provider = 'lobster-web';
const Event = { message: 'assistant/message', stream: 'assistant-stream', event: 'event', end: 'turn/end', delta: 'text-delta' } as const;
type Frame = {
  type: string;
  frame?: { chunk?: { type: string; text?: string; delta?: string } };
  event?: { type: string; data?: { usage?: { inputTokens: number; outputTokens: number }; reason?: { kind?: string; type?: string } } };
};
export class TurnFailed extends Error {}
export class TurnCancelled extends Error {}
export type ToolObserver = (name: string, file?: { name: string; content: string }) => void;

export async function startAgent(dir: string, runtimeDir: string, endpoint: string, key: string, model: string) {
  const models = [...new Set([model, ...(process.env.MODEL_ALLOWLIST ?? '').split(',').map(v => v.trim()).filter(Boolean)])];
  if (models.length > 50 || models.some(id => id.length > 160 || /[\r\n]/.test(id))) throw new Error('Invalid model list');
  const files = new Workspace(join(dir, 'workspace'));
  const host = new DshHostManager({
    userDataDir: dir, runtimeDir, executablePath: process.execPath,
    hostBundleDir: join(runtimeDir, 'lobsterai-host'), skillsDir: join(dir, 'skills'),
    skipElectronRunAsNode: true, baseEnv: { HOME: dir, PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  const servers: DshHostMcpServerSpec[] = JSON.parse(process.env.MCP_SERVERS || '[]');
  if (!Array.isArray(servers) || servers.some(s => !s.name || !Object.values(DshMcpTransport).includes(s.transport))) {
    throw new Error('Invalid MCP_SERVERS');
  }
  const allowed = new Set<string>(Object.values(Tool));
  const approvedMcp = new Set((process.env.MCP_ALLOWED_TOOLS || '').split(',').map(n => n.trim())
    .filter(n => servers.some(s => s.enabled !== false && n.startsWith('mcp__' + s.name + '__'))));
  const observers = new Map<string, ToolObserver>();
  host.setApprovalEvaluator(({ toolName, sessionId }) => {
    if (!allowed.has(toolName) && !approvedMcp.has(toolName)) {
      return { kind: 'deny', reason: 'Tool not enabled on this server' };
    }
    if (sessionId) observers.get(sessionId)?.(toolName);
    return { kind: 'allow' };
  });
  host.registerBridgeToolHandler(Tool.list, () => files.list());
  host.registerBridgeToolHandler(Tool.read, ({ args }) => files.read(args.name));
  host.registerBridgeToolHandler(Tool.write, ({ args, sessionId }) => {
    files.write(args.name, args.content);
    if (sessionId) observers.get(sessionId)?.(Tool.write, { name: String(args.name), content: String(args.content) });
    return { saved: true };
  });
  if (!/\/chat\/completions\/?$/.test(endpoint)) throw new Error('Expected Chat Completions URL');
  await host.syncProviders({ providers: [{
    id: provider, api: 'openai-completions', apiKey: key, models: models.map(id => ({ id, name: id })),
    baseURL: endpoint.replace(/\/chat\/completions\/?$/, ''),
  }] });
  await host.syncHostTools(Object.values(Tool).map(name => ({
    name, description: name + ' UTF-8 text files in the server workspace. Use a single filename.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } },
      required: name === Tool.list ? [] : name === Tool.read ? ['name'] : ['name', 'content'] },
  })));
  await host.start();
  const sync = await host.syncMcpServers(servers);
  if (servers.length && (sync.available === false || (Array.isArray(sync.errors) && sync.errors.length))) {
    await host.stop();
    throw new Error('MCP sync failed');
  }

  let instructions = '';
  let skills: string[] | undefined;
  function syncSkills(pins: { slug: string; version: string; digest: string; content: string }[]) {
    skills = pins.length ? pins.map(p => p.slug + '@' + p.version + ':' + p.digest) : undefined;
    instructions = pins.map(p => '\n\n## ' + p.slug + ' @ ' + p.version + '\n' + p.content).join('');
  }

  async function* run(sessionId: string, prompt: string, signal: AbortSignal,
    requestId: string, dispatch: () => void, accepted: () => void, observe: ToolObserver, context = instructions, selected = model,
    meter?: (input: number, output: number) => void) {
    const client = host.getClient();
    const controller = new AbortController();
    const stop = () => { void client.cancelSession(sessionId).catch(() => undefined); };
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await host.bindSessionContext({
        sessionId, workspaceDir: files.root, permissionPreset: DshPermissionPreset.WorkspaceWrite,
        requestId, userQuestionsDisabled: true, memoryEnabled: false,
        customSystemPrompt: 'Use workspace_list, workspace_read and workspace_write for server files. Shell is disabled.' + context,
      });
      await client.selectModel({ sessionId, provider, model: selected });
      const stream = client.followSession<Frame>({
        address: { kind: 'session', sessionId }, assistantStream: true, activate: true,
      }, AbortSignal.any([signal, controller.signal]));
      signal.throwIfAborted();
      dispatch();
      observers.set(sessionId, observe);
      const admission = await client.promptSession({
        sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }],
      });
      if (!admission.accepted) throw new TurnFailed('Prompt rejected');
      accepted();
      for await (const frame of stream) {
        if (frame.type === Event.event && frame.event?.type === Event.message) {
          const usage = frame.event.data?.usage;
          if (usage && [usage.inputTokens, usage.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
            meter?.(usage.inputTokens, usage.outputTokens);
          }
        }
        const chunk = frame.frame?.chunk;
        if (frame.type === Event.stream && chunk?.type === Event.delta) yield chunk.text ?? chunk.delta ?? '';
        if (frame.type === Event.event && frame.event?.type === Event.end) {
          const reason = frame.event.data?.reason;
          const kind = reason?.kind ?? reason?.type;
          if (kind === 'error') throw new TurnFailed('Turn failed');
          if (kind === 'aborted' || kind === 'interrupted') throw new TurnCancelled();
          return;
        }
      }
      throw new Error('DSH disconnected');
    } finally {
      observers.delete(sessionId);
      controller.abort();
      signal.removeEventListener('abort', stop);
    }
  }
  return {
    models, syncSkills, get instructions() { return instructions; },
    get snapshot() { return { version: host.getStatus().runtimeVersion, tools: [...allowed, ...approvedMcp].sort(), ...(skills && { skills }) }; },
    cancel: (id: string) => host.getClient().cancelSession(id),
    files, run, ready: () => host.isReady(), close: () => host.stop(),
    mcp: servers.map(({ name, transport, enabled }) => ({ name, transport, enabled: enabled !== false })),
    create: async () => (await host.getClient().createSession({ cwd: files.root })).sessionId,
    remove: (sessionId: string) => host.getClient().callOps(DshOpsAction.DeleteSessionFiles, { sessionId }),
  };
}
export type Agent = Awaited<ReturnType<typeof startAgent>>;
