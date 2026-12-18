import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { probeGitWorkspaceDirectory } from '../../main/ipcHandlers/artifactWorkspace/gitProbe';
import { applyLocalAnnounceDeliveryNormalization } from '../../main/ipcHandlers/scheduledTask/announce';
import { resolveBundledDshPaths } from '../../main/libs/dsh/dshHostManager';
import { listLocalWebServices } from '../../main/libs/localWebServices';
import { AgentId } from '../../shared/agent/constants';
import { createAgentApi } from '../agent/api';
import { WebCoordinator } from '../agent/coordinator';
import { createImApi } from '../im/api';
import { IM_ROUTE } from '../im/constants';
import { createOfficeApi } from '../office/api';
import { OnlineEditors } from '../office/online';
import { createTaskApi } from '../tasks/api';
import { AGENT_HEADER, DIRECTORY_HEADER, DIRECTORY_ROUTE, DirectoryAction, EXPERT_QUERY, FilesRoute, type WorkspaceAgent, WORKSPACES_ROUTE } from './constants';
import { createDirectories } from './directories';
import { createExperts } from './experts';
import { createFileApi } from './files';
import { createRegistry } from './registry';

const Method = { List: 'GET', Create: 'POST', Update: 'PATCH', Delete: 'DELETE' } as const;
const ErrorCode = {
  Missing: 'AGENT_NOT_FOUND', Disabled: 'AGENT_DISABLED', Protected: 'DEFAULT_AGENT_PROTECTED',
  Invalid: 'INVALID_AGENT', Closed: 'SERVICE_CLOSED', NotFound: 'NOT_FOUND', Method: 'METHOD_NOT_ALLOWED',
  Unsafe: 'UNSAFE_WORKSPACE',
} as const;
const fail = (error: string, status: number) => Response.json({ error }, { status });
const AgentPrefix = '/api/agent/';

export function createWorkspaces(directory: string, agentDataDir?: string, disk?: string, defaultProject?: string,
  policy?: import('../managedPolicy').ManagedPolicy) {
  const { home, diskRoot, globalDirectory, dataDirectory, validate, browse, workingDirectory, present } =
    createDirectories(directory, agentDataDir, disk, defaultProject);
  const registry = createRegistry(home);
  const coordinator = new WebCoordinator(id => {
    const agent = registry.find(id);
    if (agent?.enabled && !closed && !closing.has(id)) runtime(agent);
  });
  const onlineEditors = new OnlineEditors();
  const { channelsBundleDir } = resolveBundledDshPaths({ appRootDir: process.cwd(), isPackaged: false });
  let im: ReturnType<typeof createImApi> | undefined;
  const active = new Map<string, ReturnType<typeof openRuntime>>();
  const closing = new Map<string, Promise<void>>();
  const disks = new Map<string, ReturnType<typeof openDisk>>();
  let closed = false;
  const experts = createExperts(registry, dataDirectory(AgentId.Main), id => closing.has(id)
    || [...active.values()].some(entry => entry.agent.isRunning(id)));

  function workingDirectoryFor(id: string) {
    const agent = registry.find(id);
    if (!agent?.enabled) throw new TypeError('Inactive agent');
    return workingDirectory(agent);
  }

  // Agents and temporary session directories that refer to the same folder
  // share a single set of writers, editor locks and recovery drafts.
  function openDisk(root: string) {
    const office = createOfficeApi(root, name => {
      for (const instance of active.values()) instance.agent.forgetDocument(name, root);
    }, onlineEditors);
    return { office, files: createFileApi(root, office), pending: 0 };
  }

  // A bot must have only one live channel connection even when several agents
  // own schedules. Dispatch to the bound Agent and reply through the same host.
  function messaging(): ReturnType<typeof createImApi> {
    if (im) return im;
    const main = registry.find(AgentId.Main);
    if (!channelsBundleDir || !main || closed) throw new Error('Messaging is unavailable');
    const { channelHost } = runtime(main).agent;
    im = createImApi({
      dshSessions: () => coordinator.changes.list().filter(row => registry.find(row.agentId)?.enabled),
      inbox: id => {
        const profile = registry.find(id);
        if (!profile?.enabled || closed || closing.has(id)) throw new Error('Inactive agent');
        return runtime(profile).agent.inbox;
      },
      ...channelHost, channelsBundleDir, dataDir: dataDirectory(AgentId.Main), cwd: workingDirectoryFor,
    });
    return im;
  }

  function imDelivery() {
    const { channelsBridge, channelsBundleDir } = messaging();
    return { channelsBridge, channelsBundleDir };
  }

  function openRuntime(profile: WorkspaceAgent) {
    const { id } = profile;
    const dataDir = dataDirectory(id);
    const agent = createAgentApi(workingDirectory(profile), {
      coordinator, manager: experts.manager, sharedDataDir: dataDirectory(AgentId.Main), dataDir, agentId: id, agent: profile, getAgent: () => registry.find(id),
      forgetImSession: key => im?.forgetSession(key),
      getScheduler: () => tasks.scheduler, onlineEditors, imDelivery,
      channelsBundleDir,
      listAgents: registry.list, agentDataDir: () => dataDirectory(AgentId.Main), workingDirectoryFor, diskRoot,
      skillsDir: join(home, 'skills'), preferencesDir: home, managedModel: policy?.model,
      managedMedia: policy?.media,
      resolveCwd: (requested: string) => requested.trim() ? validate(requested) : workingDirectoryFor(id),
    });
    return { agent, close: agent.close };
  }

  const tasks = createTaskApi(dataDirectory(AgentId.Main), async (task, signal, runId) => {
    const profile = registry.find(task.agentId || AgentId.Main);
    if (!profile?.enabled || closed || closing.has(profile.id)) return { stopped: true };
    return runtime(profile).agent.runTask(task, signal, runId);
  }, AgentId.Main, validate, imDelivery, {
    canUse: id => !!registry.find(id)?.enabled, paused: policy?.paused,
    normalize: input => {
      applyLocalAnnounceDeliveryNormalization(input, { getIMGatewayManager: () => messaging().manager });
    },
  });

  function runtime(profile: WorkspaceAgent) {
    let instance = active.get(profile.id);
    if (!instance) {
      instance = openRuntime(profile);
      active.set(profile.id, instance);
    }
    return instance;
  }

  function releaseEditors(id: string) {
    for (const [root, disk] of disks) {
      disk.office.releaseAgent(id);
      if (!disk.pending && !disk.office.hasSessions()) disks.delete(root);
    }
  }

  function stop(id: string) {
    releaseEditors(id);
    const instance = active.get(id);
    if (!instance) return closing.get(id);
    active.delete(id);
    const done = instance.close().finally(() => closing.delete(id));
    closing.set(id, done);
    return done;
  }

  if (existsSync(join(dataDirectory(AgentId.Main), 'im.sqlite'))) {
    try { messaging(); }
    catch (error) { console.error('[WebWorkspace] Could not resume messaging', error); }
  }

  async function refreshBots() {
    await im?.sync().catch(() => console.warn('[WebWorkspace] Could not refresh messaging routes'));
  }

  async function manage(request: Request): Promise<Response> {
    const { method } = request;
    if (new URL(request.url).searchParams.has(EXPERT_QUERY)) return experts.request(request);
    if (method === Method.List) return Response.json({ agents: registry.list().map(present), diskRoot, defaultDirectory: globalDirectory });
    if (method !== Method.Create && method !== Method.Update && method !== Method.Delete) return fail(ErrorCode.Method, 405);
    const input = await request.json().catch((): null => null);
    if (closed) return fail(ErrorCode.Closed, 503);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(ErrorCode.Invalid, 400);
    let previous: WorkspaceAgent | undefined;
    if (method !== Method.Create) {
      previous = typeof input.id === 'string' ? registry.find(input.id) : undefined;
      if (!previous) return fail(ErrorCode.Missing, 404);
      if (previous.isDefault && (method === Method.Delete || input.enabled === false)) return fail(ErrorCode.Protected, 403);
      if (method === Method.Delete) {
        // Archive instead of recursively removing files and conversation history.
        experts.manager.deleteAgent(previous.id);
        await stop(previous.id);
        await refreshBots();
        return Response.json({ ok: true });
      }
    }
    if (input.workingDirectory !== undefined) {
      if (typeof input.workingDirectory !== 'string') return fail(ErrorCode.Invalid, 400);
      try {
        input.workingDirectory = input.workingDirectory.trim() ? validate(input.workingDirectory) : '';
      } catch {
        return fail(ErrorCode.Unsafe, 400);
      }
    }
    let agent: WorkspaceAgent;
    try { agent = experts.profile(input, previous); }
    catch (error) {
      if (error instanceof Error) return fail(ErrorCode.Invalid, 400);
      throw error;
    }
    const changed = previous && present(previous).workingDirectory !== present(agent).workingDirectory;
    if (!agent.enabled) await stop(agent.id);
    if (agent.enabled && previous && (!previous.enabled || (changed && !active.has(agent.id)))) {
      await closing.get(agent.id);
    }
    if (previous && (previous.enabled !== agent.enabled || changed)) await refreshBots();
    return Response.json({ agent: present(agent) });
  }

  async function dispatch(id: string, request: Request): Promise<Response> {
    if (closing.has(id)) await closing.get(id);
    if (closed) return fail(ErrorCode.Closed, 503);
    const profile = registry.find(id);
    if (!profile) return fail(ErrorCode.Missing, 404);
    if (!profile.enabled) return fail(ErrorCode.Disabled, 403);
    const path = new URL(request.url).pathname;
    if (path === FilesRoute.Services && request.method === Method.Create) {
      const options = await request.json().catch((): null => null);
      return Response.json({ success: true, value: await listLocalWebServices(options, Number(new URL(request.url).port), fetch) });
    }
    if (path === DIRECTORY_ROUTE) {
      if (request.method !== Method.Create) return fail(ErrorCode.Method, 405);
      const body = await request.json().catch((): null => null);
      if (typeof body?.path !== 'string') return fail(ErrorCode.Invalid, 400);
      try {
        const path = body.path.trim() ? validate(body.path) : workingDirectory(profile);
        if (body.action === DirectoryAction.Create) {
          if (typeof body.name !== 'string') return fail(ErrorCode.Invalid, 400);
          return Response.json(await browse(path, body.name.trim()));
        }
        if (body.action === DirectoryAction.Browse) return Response.json(await browse(path));
        return Response.json({ path });
      } catch {
        return fail(ErrorCode.Unsafe, 400);
      }
    }
    let instance: ReturnType<typeof runtime>;
    try {
      const office = path.startsWith('/api/office/');
      if (office || path.startsWith('/api/files/')) {
        const header = request.headers.get(DIRECTORY_HEADER);
        const root = header ? validate(decodeURIComponent(header)) : workingDirectory(profile);
        if (path === FilesRoute.Git && request.method === Method.List) {
          return Response.json({ success: true, value: await probeGitWorkspaceDirectory(root) });
        }
        const disk = disks.get(root) ?? openDisk(root);
        disks.set(root, disk);
        disk.pending++;
        try {
          return await (office ? disk.office : disk.files)(request);
        } finally {
          disk.pending--;
          if (!disk.pending && !disk.office.hasSessions()) disks.delete(root);
        }
      }
      instance = runtime(profile);
    } catch (error) {
      console.error('[WebWorkspace] Cannot open workspace:', error);
      return fail(ErrorCode.Unsafe, 403);
    }
    if (path.startsWith(AgentPrefix)) return instance.agent(request);
    if (path.startsWith('/api/tasks/')) return tasks(request);
    return fail(ErrorCode.NotFound, 404);
  }

  async function forAgent(agentId: string, request: Request) {
    if (!new URL(request.url).pathname.startsWith(AgentPrefix)) return fail(ErrorCode.NotFound, 404);
    return dispatch(agentId, request);
  }
  async function handle(request: Request) {
    if (closed) return fail(ErrorCode.Closed, 503);
    const path = new URL(request.url).pathname;
    if (path === WORKSPACES_ROUTE) return manage(request);
    if (path === IM_ROUTE) return messaging().handle(request);
    return dispatch(request.headers.get(AGENT_HEADER) ?? AgentId.Main, request);
  }
  async function close() {
    if (closed) return;
    closed = true;
    await tasks.close();
    await Promise.all([...active.values()].map(instance => instance.agent.inbox.close()));
    await im?.close().catch(error => console.error('[WebWorkspace] Could not close messaging', error));
    for (const id of active.keys()) stop(id);
    try { await Promise.all(closing.values()); }
    finally { registry.close(); }
  }
  function status() {
    let due: number | null = null;
    const jobs = tasks.scheduler.listTasks();
    for (const task of jobs) {
      const next = task.state.nextRunAtMs;
      if (task.enabled && next !== null && (due === null || next < due)) due = next;
    }
    const busy = tasks.scheduler.hasRunningTasks() || !!im?.active() || !coordinator.turns().next().done
      || [...disks.values()].some(disk => disk.pending > 0 || disk.office.hasSessions());
    const running = Math.max(tasks.scheduler.getRunningTaskIds().length, [...coordinator.turns()].length);
    return { busy, due, ...policy?.report(jobs.length, running, active.get(AgentId.Main)?.agent.mcpCount() ?? 0, tasks.report()) };
  }
  const consumeDshView = (url: URL, session?: string) => coordinator.tickets.consume(url, session);
  function prepare() {
    const main = registry.find(AgentId.Main);
    if (!main) throw new Error('Missing primary agent');
    runtime(main);
  }
  return Object.assign(handle, { forAgent, close, status, prepare, onlineEditors, consumeDshView });
}
