import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

import type { CoworkMessage } from '../../main/coworkStore';
import { FEISHU_HISTORY_TOOL } from '../../main/im/feishuHistoryTool';
import type { ResolvePopoScheduleGroup } from '../../main/im/popoScheduledDelivery';
import { DshRuntimeAdapter } from '../../main/libs/agentEngine/dshRuntimeAdapter';
import { CoworkRuntimeDiagnosticEvent, type CoworkStartOptions, type PermissionRequest } from '../../main/libs/agentEngine/types';
import { createDshAgentRulesProvider } from '../../main/libs/dsh/dshAgentRulesTool';
import { resolveAllowedSkillIdsForTurn } from '../../main/libs/dsh/dshAgentSync';
import { BUILTIN_MEMORY_TOOL_NAMES as MemoryTool, BUILTIN_SCHEDULE_TOOL_NAME, evaluateDshToolApproval, type HostToolProvider, LobsterScheduleAction, wireDshHostBridge } from '../../main/libs/dsh/dshHostBridgeWiring';
import { DshHostManager, type DshHostToolDescriptor, resolveBundledDshPaths } from '../../main/libs/dsh/dshHostManager';
import { dshHtmlRenderToolDescriptor } from '../../main/libs/dsh/dshHtmlRenderTool';
import { resolveDshReasoningEffort } from '../../main/libs/dsh/dshProviderSync';
import { AgentModelSelectionMode } from '../../shared/agent/constants';
import { DECISION_EVALUATE_TOOL_NAME } from '../../shared/decisionModel/constants';
import { DSH_AGENT_RULES_TOOL, DSH_HTML_RENDER_TOOL, DSH_SKILL_INSTALL_TOOL, DshOpsAction, DshPermissionPreset, DshProgressiveCapability, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { Media } from '../../shared/localWeb/media';
import { MediaSelectionMode } from '../../shared/media/defaultPolicy';
import { OfficeEditorId } from '../../shared/office/core/officeEditor';
import { CoreSkillId } from '../../shared/skills/constants';
import { createWebBrowser } from '../browse/browser';
import { htmlProvider } from '../browse/html';
import { WEB_MODEL_PROVIDER as PROVIDER } from '../im/model';
import type { createMcpApi } from '../mcp/api';
import { MCP_PREFIX } from '../mcp/constants';
import { IMAGE_TOOL, imageProvider } from '../media/image';
import { isMediaTool, managedProvider } from '../media/managed';
import { attachSubagents, buildRoster } from '../workspaces/delegation';
import { createSideManager } from './advancedSide';
import { bindAdvancedStore } from './advancedStore';
import { toApproval } from './approval';
import { buildWebProviders, defaultModelRef, isConfigured, type ModelConfig, resolveWebModel } from './config';
import { AgentError, AgentEvent, AgentRole } from './constants';
import { WebCoordinator } from './coordinator';
import { decisionProvider } from './decision';
import { workspaceSnapshot } from './ecosystem';
import { AgentMemory } from './memory';
import { sessionMessage } from './messages';
import { runtimeLayout } from './runtime.cjs';
import { scheduleTools } from './scheduled';
import { createSkillInstaller } from './skillInstaller';
import { SkillCatalog } from './skills';
import type { SessionStore } from './store';
import { markAccepted } from './submissions';
import { failure, type Turn } from './turn';

const Decision = { Allow: 'allow', Deny: 'deny', Ask: 'ask' } as const;
const RuntimeEvent = {
  ConnectionChange: 'connectionChange', Message: 'message', Update: 'messageUpdate', Permission: 'permissionRequest', Error: 'error',
} as const;
const EDITOR_CAPABILITIES = {
  [OfficeEditorId.Sheet]: DshProgressiveCapability.Excel,
  [OfficeEditorId.Word]: DshProgressiveCapability.Word,
  [OfficeEditorId.Slides]: DshProgressiveCapability.Ppt,
} as const;

export interface Active {
  imHistory?: HostToolProvider;
  imageTool?: HostToolProvider;
  turn: Turn;
  requestId: string;
  id: string;
  model: string;
  config: ModelConfig;
  cwd: string;
  error?: AgentError;
  skills: string[];
  sent: Map<string, string>;
  im: boolean;
  mcpTools: Map<string, string>;
  admission: PromiseWithResolvers<boolean>;
  steer?: { key: string; done: Promise<void> };
}

type McpPort = Pick<ReturnType<typeof createMcpApi>, 'listTools' | 'callTool'>;

function classify(error: unknown): AgentError {
  const text = String(error);
  if (text.includes(AgentError.Budget) || /\b402\b|payment.required/i.test(text)) return AgentError.Budget;
  if (/401|403|api.key|unauthorized/i.test(text)) return AgentError.Auth;
  if (/429|rate.limit/i.test(text)) return AgentError.RateLimit;
  return AgentError.Provider;
}

/** Each Agent binds its own Cowork session port to the shared desktop host. */
export class Harness {
  readonly browser: ReturnType<typeof createWebBrowser>;
  readonly skills: SkillCatalog;
  private readonly agentRules?: HostToolProvider;
  private readonly skillInstaller: HostToolProvider;
  private readonly decision: HostToolProvider;
  readonly host: DshHostManager;
  readonly children: ReturnType<typeof attachSubagents>;
  readonly adapter: DshRuntimeAdapter;
  readonly sideChats: ReturnType<typeof createSideManager>;
  readonly memory: AgentMemory;
  private readonly bridge: ReturnType<typeof wireDshHostBridge>;
  im?: { history: HostToolProvider; resolvePopoGroup: ResolvePopoScheduleGroup };
  private readonly active = new Map<string, Active>();
  readonly coordinator: WebCoordinator;
  private readonly release: () => Promise<void>;
  private readonly connectionChanged = () => {
    for (const { turn } of this.active.values()) turn.connectionChanged();
  };

  constructor(private readonly store: SessionStore, private readonly mcp: McpPort, config: () => ModelConfig) {
    const { agentId } = store.options;
    const dataDir = store.options.sharedDataDir ?? store.options.dataDir;
    this.skills = new SkillCatalog(store);
    this.decision = decisionProvider(config);
    this.skillInstaller = createSkillInstaller(this.skills, id => this.active.get(id));
    const home = join(dataDir, 'home');
    const skillsDir = this.skills.userDirectory;
    for (const dir of [home, skillsDir, join(dataDir, 'workspaces', agentId)]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const paths = resolveBundledDshPaths({ appRootDir: process.cwd(), isPackaged: false });
    const layout = runtimeLayout(process.cwd());
    this.coordinator = store.options.coordinator ?? new WebCoordinator();
    const lease = this.coordinator.open(() => new DshHostManager({
      // Never start an old cache whose patch fingerprint or platform failed validation.
      ...paths, runtimeDir: process.env.LOBSTER_WEB_RUNTIME_DIR || layout.selected || join(layout.base, 'not-installed'),
      channelsBundleDir: store.options.channelsBundleDir ?? null, userDataDir: dataDir, skillsDir,
      executablePath: process.execPath, skipElectronRunAsNode: true,
      baseEnv: { HOME: home, USERPROFILE: home, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter), LANG: process.env.LANG,
        SystemRoot: process.env.SystemRoot, TZ: process.env.TZ },
    }), this.active, store);
    this.release = lease.release;
    const host = this.host = lease.host;
    this.browser = this.coordinator.getBrowser(() => createWebBrowser({
      dataDir: store.options.preferencesDir ?? dataDir, host,
    }));
    this.children = attachSubagents(store, host, lease.bridge);
    bindAdvancedStore(store.db);
    this.memory = new AgentMemory(store);
    const manager = store.options.manager;
    if (manager) {
      this.agentRules = createDshAgentRulesProvider({
        getAgent: id => manager.getAgent(id),
        updateAgent: (id, changes) => manager.updateAgent(id, changes),
        resolveWorkspaceDir: id => this.memory.service.getAgentWorkspaceDir(id),
      });
    }
    const live = (id: string) => {
      const active = this.active.get(id);
      return active ? !active.turn.signal.aborted : this.coordinator.external.isFollowing(id);
    };
    this.bridge = wireDshHostBridge({
      resolvePopoScheduleGroup: (id, group) => this.im?.resolvePopoGroup(id, group),
      scheduler: scheduleTools(store, live),
      hostManager: lease.bridge, memoryService: this.memory.service, isMemoryEnabled: () => this.memory.enabled,
    });
    host.on(RuntimeEvent.ConnectionChange, this.connectionChanged);
    lease.bridge.setApprovalEvaluator(request => {
      const active = this.active.get(request.coworkSessionId ?? '');
      if (!request.coworkSessionId || !live(request.coworkSessionId)) return { kind: Decision.Deny };
      const { toolName } = request;
      const policy = evaluateDshToolApproval(request, {
        isToolAllowedAlways: args => this.adapter.isToolAllowedInSession(args),
      });
      if (policy.kind === Decision.Deny) return policy;
      if (this.browser.handles(toolName)) {
        const browser = this.browser.approval(toolName, request.permissionPreset);
        return browser.kind === Decision.Ask && policy.kind === Decision.Allow ? policy : browser;
      }
      if (toolName === DSH_HTML_RENDER_TOOL) {
        return { kind: request.permissionPreset === DshPermissionPreset.ReadOnly ? Decision.Deny : Decision.Allow };
      }
      if (isMediaTool(toolName)) {
        if (!active?.imageTool?.listDescriptors().some(tool => tool.name === toolName)) return { kind: Decision.Deny };
        return { kind: active?.imageTool && request.permissionPreset !== DshPermissionPreset.ReadOnly ? Decision.Allow : Decision.Deny };
      }
      if (active?.mcpTools.has(toolName) || active?.turn.tools?.some(tool => tool.name === toolName)) {
        return { kind: Decision.Allow };
      }
      // DSH chooses the effective preset per turn, including scheduled auto-approval.
      const changesSchedule = toolName === BUILTIN_SCHEDULE_TOOL_NAME &&
        (request.args as { action?: string } | null)?.action !== LobsterScheduleAction.List;
      if ((toolName === MemoryTool.Save || changesSchedule) && request.permissionPreset !== DshPermissionPreset.FullAccess) {
        return { kind: request.permissionPreset === DshPermissionPreset.ReadOnly ? Decision.Deny
          : policy.kind === Decision.Allow ? Decision.Allow : Decision.Ask };
      }
      return policy;
    });
    lease.bridge.setFallbackBridgeToolHandler(request => {
      const active = this.active.get(request.coworkSessionId ?? '');
      if (!request.coworkSessionId || !live(request.coworkSessionId) || request.signal?.aborted) {
        return failure('This call is not bound to the active document.');
      }
      const id = request.coworkSessionId;
      const cwd = active?.cwd ?? request.workspaceDir;
      if (!cwd) return failure('Missing session working directory.');
      const signal = active ? (request.signal ? AbortSignal.any([active.turn.signal, request.signal]) : active.turn.signal)
        : request.signal ?? AbortSignal.timeout(210_000);
      if (request.toolName === FEISHU_HISTORY_TOOL && this.im && active?.im) {
        return this.im.history.execute(request.toolName, request.args, { ...request, agentId });
      }
      if (request.toolName === DECISION_EVALUATE_TOOL_NAME && this.decision.listDescriptors().length) {
        return this.decision.execute(request.toolName, request.args, {
          ...request, agentId: request.agentId || agentId,
          signal,
        });
      }
      if (isMediaTool(request.toolName)) {
        if (!active?.imageTool?.listDescriptors().some(tool => tool.name === request.toolName)) return failure('Tool unavailable');
        if (!active?.imageTool || this.adapter.getEffectivePermissionPreset(id) === DshPermissionPreset.ReadOnly) {
          return failure('Image generation is unavailable for this task.');
        }
        return active.imageTool.execute(request.toolName, request.args, { ...request, agentId });
      }
      if (request.toolName === DSH_AGENT_RULES_TOOL && this.agentRules) {
        return this.agentRules.execute(request.toolName, request.args, { ...request, agentId: request.agentId || agentId });
      }
      if (request.toolName === DSH_HTML_RENDER_TOOL) {
        if (this.adapter.getEffectivePermissionPreset(id) === DshPermissionPreset.ReadOnly) return failure('This task is read-only.');
        return htmlProvider(cwd).execute(request.toolName, request.args, { ...request, agentId, signal });
      }
      if (request.toolName === DSH_SKILL_INSTALL_TOOL) {
        return this.skillInstaller.execute(request.toolName, request.args, { ...request, agentId });
      }
      if (this.browser.handles(request.toolName)) {
        return this.browser.execute(request.toolName, request.args, {
          id, agentId, cwd, preset: this.adapter.getEffectivePermissionPreset(id), signal,
        });
      }
      if (!active) return failure('This tool requires a live LobsterAI chat.');
      if (active.mcpTools.has(request.toolName)) return this.callMcp(active, request.toolName, request.args, request.signal);
      if (this.adapter.getEffectivePermissionPreset(active.id) === DshPermissionPreset.ReadOnly
        && !active.turn.editors.some(entry => request.toolName === entry.agent.guidance?.readTool)) return failure('This task is read-only.');
      return active.turn.execute(request.toolName, request.args);
    });

    this.sideChats = createSideManager(store, host, () => this.adapter, config, this.skills);
    this.adapter = new DshRuntimeAdapter({
      sideChatManager: this.sideChats,
      store, subagentSessions: this.children,
      resolveDefaultPermissionPreset: () => store.defaultPreset,
      hostManager: {
        start: () => host.start(), isReady: () => host.isReady(), getClient: () => host.getClient(),
        setPermissionPreset: (...args) => host.setPermissionPreset(...args),
        consumeApprovalCallContext: (...args) => host.consumeApprovalCallContext(...args),
        deleteSessionFiles: id => host.deleteSessionFiles(id),
        bindSessionContext: async context => {
          // A native steer patches the request ID on an already-bound session.
          // Never let a steer for a different profile or turn rebind its context.
          if (!context.coworkSessionId && context.requestId) {
            const sender = [...this.active.values()].find(item => item.steer?.key === context.requestId
              && this.adapter.resolveExistingDshSessionId(item.id) === context.sessionId);
            if (!sender || sender.turn.signal.aborted || sender.turn.unattended) throw new Error(AgentError.Expired);
            return host.bindSessionContext(context);
          }
          const active = this.active.get(context.coworkSessionId ?? '');
          if (active && context.requestId && store.messageEdits.pending(active.id)?.runId === context.requestId) {
            // The desktop edit coordinator generates the replacement request id.
            active.requestId = context.requestId;
          }
          if (!active || active.turn.signal.aborted || (context.requestId && context.requestId !== active.requestId)) {
            throw new Error(AgentError.Expired);
          }
          // The desktop capability resolver is agent-wide. Browser editors belong
          // to a single turn, so bind their capability at the session boundary.
          const unlocked = new Set(context.unlockedCapabilities);
          for (const cap of Object.values(EDITOR_CAPABILITIES)) unlocked.delete(cap);
          for (const editor of active.turn.editors) unlocked.add(EDITOR_CAPABILITIES[editor.id]);
          return host.bindSessionContext({
            ...context, workspaceDir: active.cwd, agentId, userQuestionsDisabled: active.turn.unattended || active.im,
            memoryEnabled: this.memory.enabled, unlockedCapabilities: [...unlocked],
            allowedSkillIds: active.skills, officeAgentPrompt: active.turn.instructions,
          });
        },
      },
      resolveModelSelection: (id, override, thinking) => {
        const active = this.active.get(id);
        if (!active) return null;
        const selected = resolveWebModel(active.config, override || active.model);
        const model = buildWebProviders(active.config, [active.model]).providers
          .find(provider => provider.id === selected.provider)?.models.find(entry => entry.id === selected.model);
        return { ...selected, supportsImage: model?.supportsImage, contextWindow: model?.contextWindow,
          reasoningEffort: resolveDshReasoningEffort({ thinkingLevel: thinking ?? store.row(id)?.thinkingLevel,
            thinkingConfig: model?.thinkingConfig, runtimeProfile: model?.runtimeProfile }) };
      },
      resolveAllowedSkillIds: id => this.active.get(id)?.skills ?? [],
    });

    this.coordinator.external.register(store, this.adapter, host);
    this.adapter.on(CoworkRuntimeDiagnosticEvent.ExecutionAccepted, (id, requestId) => {
      const active = this.active.get(id);
      if (!active || active.turn.unattended || active.requestId !== requestId) return;
      active.admission.resolve(true);
      markAccepted(store, id, requestId, active.turn);
    });
    this.adapter.on(RuntimeEvent.Error, (id, error) => {
      const active = this.active.get(id);
      if (active) active.error = classify(error);
    });
    this.adapter.on(RuntimeEvent.Message, (id: string, message: CoworkMessage) => this.publish(id, message));
    this.adapter.on(RuntimeEvent.Update, (id: string, messageId: string, content: string, metadata) => {
      const message = store.getMessage(id, messageId);
      const active = this.active.get(id);
      if (message?.type === AgentRole.User && metadata?.dshDelivery !== undefined && active && !active.turn.unattended) {
        active.turn.sendChatEvent({ type: AgentEvent.Delivery, message: sessionMessage(message) });
      }
      if (message && message.type !== AgentRole.User) {
        this.publish(id, { ...message, content, metadata: { ...message.metadata, ...metadata } });
      }
    });
    this.adapter.on(RuntimeEvent.Permission, (id: string, request: PermissionRequest) => {
      const active = this.active.get(id);
      // The original IM relay owns these requests, including allow-for-session.
      if (!active || active.im) return;
      void this.permission(id, request).catch(() => {
        if (active && this.active.get(id) === active) this.adapter.stopSession(id);
      });
    });
  }

  private async callMcp(active: Active, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    if (!active.mcpTools.has(name)) return failure('MCP is unavailable.');
    const allowed = active.turn.unattended || await active.turn.confirmTool(name, JSON.stringify({ tool: active.mcpTools.get(name), args }));
    if (!allowed || this.active.get(active.id) !== active) return failure('MCP request was declined.');
    const combined = signal ? AbortSignal.any([active.turn.signal, signal]) : active.turn.signal;
    try {
      combined.throwIfAborted();
      return { text: await this.mcp.callTool(name, args, combined) };
    } catch {
      return failure('The MCP server could not complete this request.');
    }
  }

  recovery(id: string) {
    const since = this.host.getDisconnectedAt();
    if (since === null) return null;
    const task = this.adapter.getRecoveryTask(id);
    return task ? { ...task, since: Math.max(since, task.since) } : null;
  }

  async permissions(id?: string, next?: unknown) {
    if (id && !this.store.row(id)) return { ok: false };
    if (next !== undefined) {
      const preset = parseDshPermissionPreset(next);
      if (!preset || (id && this.active.get(id)?.turn.unattended)) return { ok: false };
      // A stopped host returns a deferred receipt. Existing native sessions
      // require an explicit acknowledgement before persisting the new preset.
      if (id && this.store.row(id)?.nativeId && !this.host.isReady()) await this.start();
      await this.adapter.setSessionPermissionPreset(preset, id);
      if (!id) this.store.defaultPreset = preset;
    }
    return { ok: true, preset: this.adapter.getEffectivePermissionPreset(id), defaultPreset: this.store.defaultPreset };
  }

  private publish(id: string, message: CoworkMessage) {
    const active = this.active.get(id);
    if (!active || active.turn.unattended || active.turn.signal.aborted || message.metadata?.isThinking) return;
    if (message.type === AgentRole.User && message.metadata?.steer === true) {
      active.turn.sendChatEvent({ type: AgentEvent.UserMessage, message: sessionMessage(message) });
      return;
    }
    if (message.type === AgentRole.ToolUse || message.type === AgentRole.ToolResult || message.type === AgentRole.System) {
      const item = sessionMessage(message);
      if (item) active.turn.tool(item.metadata?.toolName ?? '', '', item);
      return;
    }
    if (message.type !== AgentRole.Assistant) return;
    const previous = active.sent.get(message.id) ?? '';
    if (!message.content.startsWith(previous)) return;
    active.sent.set(message.id, message.content);
    active.turn.delta(message.content.slice(previous.length), message.id);
  }

  async steer(id: string, turn: Turn, key: string, text: string) {
    const active = this.active.get(id);
    const checkAccess = () => {
      if (!active || active.turn !== turn || this.active.get(id) !== active || turn.unattended || turn.signal.aborted) {
        throw new Error(AgentError.Expired);
      }
    };
    checkAccess();
    if (!active || active.steer) throw new Error(AgentError.Busy);
    // The session packet precedes host startup. Injecting into DSH before
    // admission could launch an independent turn through its idle fallback.
    if (!await active.admission.promise) throw new Error(AgentError.Expired);
    checkAccess();
    if (active.steer) throw new Error(AgentError.Busy);
    const completion = Promise.withResolvers<void>();
    active.steer = { key, done: completion.promise };
    try {
      return await this.adapter.submitSteer(id, text, key, {
        checkAccess,
        // The web caller can open a fresh socket for a regular continuation.
        submitContinuation: async () => { throw new Error(AgentError.NoTurn); },
      });
    } finally {
      active.steer = undefined;
      completion.resolve();
    }
  }

  private async finishSteer(active: Active) {
    await active.steer?.done;
    const { id, turn } = active;
    // If the previous turn ended during admission, the original adapter
    // attaches a follow watcher. Keep the socket alive for that response.
    if (!this.adapter.isLocallyActiveTurn(id) || turn.signal.aborted) return;
    await new Promise<void>(resolve => {
      const settled = (sessionId: string) => { if (id === sessionId) done(); };
      const done = () => {
        this.adapter.off('complete', settled);
        this.adapter.off('sessionStopped', settled);
        this.adapter.off(RuntimeEvent.Error, settled);
        turn.signal.removeEventListener('abort', done);
        resolve();
      };
      this.adapter.on('complete', settled);
      this.adapter.on('sessionStopped', settled);
      this.adapter.on(RuntimeEvent.Error, settled);
      turn.signal.addEventListener('abort', done, { once: true });
    });
  }

  private async permission(id: string, request: PermissionRequest) {
    const active = this.active.get(id);
    const valid = () => !active?.turn.signal.aborted && this.active.get(id) === active;
    const result = active?.id === id && !active.turn.unattended && valid()
      ? await active.turn.confirmRequest(toApproval(request)).catch((): null => null) : null;
    await this.adapter.respondToPermission(request.requestId, result && valid()
      ? result : { behavior: Decision.Deny, message: 'User declined or the task expired.' });
  }

  async start() {
    try {
      await this.host.start();
      const health = await this.host.getClient().callOps<{ pluginsReady?: Record<string, boolean> }>(DshOpsAction.Health);
      if (!health.pluginsReady?.approvalGuard || !health.pluginsReady?.hostTools) throw new Error(AgentError.DshUnavailable);
      this.coordinator.external.attach();
    } catch {
      throw new Error(AgentError.DshUnavailable);
    }
  }

  // Only host-wide configuration changes are serialized. Inference, tool
  // execution and approval waits continue independently in each conversation.
  private async sync(config: ModelConfig, active: Active | undefined, catalog: ReturnType<SkillCatalog['list']>) {
    await this.start();
    active?.turn.signal.throwIfAborted();
    const roster = buildRoster(this.store, catalog, PROVIDER);
    const models = new Set([...this.coordinator.turns()].map(item => item.model));
    for (const spec of roster) {
      if (!spec.modelSelection) continue;
      const ref = spec.modelSelection.model;
      models.add(ref);
      spec.modelSelection = { ...spec.modelSelection, ...resolveWebModel(config, ref) };
    }
    await this.host.syncProviders(isConfigured(config) ? {
      ...buildWebProviders(config, models),
      ...(!active && { initialWebModel: resolveWebModel(config, defaultModelRef(config)) }),
    } : { providers: [] });
    const enabledIds = catalog.filter(skill => skill.enabled).map(skill => skill.id);
    await this.host.syncSkillsPolicy({
      enabledIds, disabledIds: catalog.filter(skill => !skill.enabled).map(skill => skill.id),
      skillsDir: this.skills.userDirectory, bundledDir: this.skills.directory, bundledIds: this.skills.bundledIds,
      modelHiddenIds: this.skills.email.enabled() ? [] : [CoreSkillId.Email],
    });
    await this.host.syncMemoryPolicy({ enabled: this.memory.enabled });
    await this.host.syncWebAccessPolicy(this.browser.policy());
    const tools = new Map<string, DshHostToolDescriptor>();
    for (const tool of this.browser.listDescriptors()) tools.set(tool.name, tool);
    for (const tool of this.agentRules?.listDescriptors() ?? []) tools.set(tool.name, tool);
    for (const tool of this.skillInstaller.listDescriptors()) tools.set(tool.name, tool);
    for (const tool of this.decision.listDescriptors()) tools.set(tool.name, tool);
    tools.set(DSH_HTML_RENDER_TOOL, dshHtmlRenderToolDescriptor);
    const directories = new Set(roster.flatMap(spec => spec.workingDirectory ? [spec.workingDirectory] : []));
    for (const item of this.coordinator.turns()) {
      directories.add(item.cwd);
      for (const tool of item.imageTool?.listDescriptors() ?? []) tools.set(tool.name, tool);
      if (item.im && item.imHistory) {
        for (const tool of item.imHistory.listDescriptors()) tools.set(tool.name, tool);
      }
      for (const tool of item.turn.tools ?? []) {
        // Never put another session's filename in the process-wide tool schema.
        const properties = { ...tool.inputSchema.properties, path: { type: 'string', description: 'The document filename or absolute path.' } };
        tools.set(tool.name, { ...tool, inputSchema: { ...tool.inputSchema, properties }, timeoutMs: 210_000 });
      }
    }
    for (const { name, description, displayName, inputSchema } of await this.mcp.listTools()) {
      if (!name.startsWith(MCP_PREFIX) || tools.has(name)) continue;
      active?.mcpTools.set(name, displayName || name);
      tools.set(name, { name, description, inputSchema, timeoutMs: 210_000 });
    }
    await this.host.syncHostTools([...tools.values()]);
    const known = !active || this.coordinator.viewEnabled ? workspaceSnapshot(this.store, directories) : undefined;
    await this.host.syncAgents(roster, [...directories], known);
    const bindings = this.children.listAgentBindings();
    if (bindings.length) await this.host.syncSubagentBindings(bindings, { replace: false });
  }

  async run(config: ModelConfig, prompt: string, turn: Turn, id: string, resume: boolean,
    modelOverride = '', activeSkillIds: string[] = [], nativeOptions?: CoworkStartOptions, userRequestId?: string,
    nativeAction?: (options: CoworkStartOptions) => Promise<void>, sideParent?: string) {
    if (this.active.has(id)) throw new Error(AgentError.Busy);
    const { agentId, getAgent, agent } = this.store.options;
    const profile = getAgent?.() ?? agent;
    const catalog = this.skills.list();
    const enabledIds = catalog.filter(skill => skill.enabled).map(skill => skill.id);
    const skills = resolveAllowedSkillIdsForTurn({ agentId, agentSkillIds: profile?.skillIds, optionSkillIds: enabledIds }) ?? enabledIds;
    const cwd = this.store.row(sideParent ?? id)?.cwd || this.store.root;
    const model = modelOverride || (profile?.modelSelectionMode === AgentModelSelectionMode.Inherit
      ? defaultModelRef(config) : profile?.model?.trim() || defaultModelRef(config));
    const requestId = nativeOptions?.requestId ?? userRequestId ?? randomUUID();
    const selected = resolveWebModel(config, model);
    if (config.providers && !config.providers[selected.provider]?.models.some(entry => entry.id === selected.model)) {
      throw new Error(AgentError.InvalidConfig);
    }
    const active: Active = { turn, im: !!nativeOptions?.imPlatform, requestId, id, model, config, cwd, skills, sent: new Map(), mcpTools: new Map(),
      admission: Promise.withResolvers<boolean>() };
    active.imHistory = this.im?.history;
    const service = this.store.options.managedMedia;
    const available = service?.models() ?? [];
    const image = service ? undefined : config.media?.image;
    if (service && available.length) active.imageTool = managedProvider(service, {
      cwd, signal: turn.signal, attachments: nativeOptions?.imageAttachments,
      approve: async (name, detail) => !turn.unattended && await turn.confirmTool(name, detail),
    });
    else if (image) active.imageTool = imageProvider(image, {
      cwd, signal: turn.signal, attachments: nativeOptions?.imageAttachments,
      approve: async detail => turn.unattended || await turn.confirmTool(IMAGE_TOOL, detail),
    });
    this.active.set(id, active);
    const stop = () => { if (!sideParent) this.adapter.stopSession(id); };
    turn.signal.addEventListener('abort', stop, { once: true });
    try {
      await this.coordinator.synchronize(() => this.sync(config, active, catalog));
      turn.signal.throwIfAborted();
      const options = {
        ...nativeOptions, agentId, workspaceRoot: cwd, messageSkillIds: activeSkillIds.filter(item => skills.includes(item)),
        requestId, skipTodoUpdates: nativeOptions?.skipTodoUpdates, skipInitialUserMessage: !nativeOptions || nativeOptions.skipInitialUserMessage === true,
        mediaSelection: service ? { mode: MediaSelectionMode.Auto,
          imageModelId: available.find(item => item.kind === Media.Image)?.id,
          videoModelId: available.find(item => item.kind === Media.Video)?.id,
        } : image ? { mode: MediaSelectionMode.Auto, imageModelId: image.model } : nativeOptions?.mediaSelection,
        systemPrompt: [profile?.systemPrompt, nativeOptions?.systemPrompt, turn.instructions,
          available.length ? 'Enterprise media results are asynchronous. Return the task IDs. Users can preview them in the media studio.' : '',
          active.imageTool && nativeOptions?.imageAttachments?.length
            ? 'The image editing tool accepts these attached image filenames: ' + JSON.stringify(nativeOptions.imageAttachments.map(item => item.name))
            : ''].filter(Boolean).join('\n'),
      };
      if (nativeAction) {
        await nativeAction(options);
        if (this.adapter.isLocallyActiveTurn(id)) active.admission.resolve(true);
      } else if (resume) await this.adapter.continueSession(id, prompt, options);
      else await this.adapter.startSession(id, prompt, options);
      if (!sideParent && (active.steer || nativeAction)) await this.finishSteer(active);
      if (active.error) throw new Error(active.error);
    } finally {
      active.admission.resolve(false);
      this.active.delete(id);
      turn.signal.removeEventListener('abort', stop);
    }
  }

  async openEcosystem(config: ModelConfig, origin: string, session?: string) {
    return this.coordinator.synchronize(async () => {
      await this.sync(config, undefined, this.skills.list());
      this.coordinator.viewEnabled = true;
    }).then(() => this.coordinator.tickets.issue(this.host, origin, session));
  }

  async refreshEcosystem(config: ModelConfig) {
    if (!this.coordinator.viewEnabled) return;
    await this.coordinator.synchronize(() => this.sync(config, undefined, this.skills.list()));
  }

  async close() {
    this.coordinator.external.unregister(this.adapter);
    this.adapter.stopAllSessions();
    await this.adapter.waitForPendingStops();
    this.adapter.detachClientHandlers();
    this.host.off(RuntimeEvent.ConnectionChange, this.connectionChanged);
    await this.release();
    this.bridge.dispose();
    this.skills.close();
    this.memory.service.close();
  }
}
