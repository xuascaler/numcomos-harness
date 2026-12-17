import { AgentId, AgentModelSelectionMode, AgentSource, SubagentCollaborationMode } from '@shared/agent/constants';
import { CoworkIpcChannel as Command, CoworkSubmissionReceiptState as Receipt } from '@shared/cowork/constants';
import { CoworkSteerStatus } from '@shared/cowork/steer';
import { DEFAULT_DSH_PERMISSION_PRESET } from '@shared/dshEngine/hostConstants';
import { SkillAction } from '@shared/localWeb/skillConstants';

import { Action, Extension, ExtensionAction, type ExtensionItem, Route } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import { AgentEngine, AgentError, AgentRoute } from '../../web/agent/constants';
import { McpRoute, WebMcpTransport } from '../../web/mcp/constants';
import { type WorkspaceAgent, WORKSPACES_ROUTE } from '../../web/workspaces/constants';
import { pendingChat, stopChat } from './enterpriseChat';
import { enterpriseFiles } from './enterpriseFiles';
import { catalog, serverRoot as root, transcript } from './enterpriseHistory';
import { enterpriseTasks } from './enterpriseTasks';

const agent: WorkspaceAgent = {
  id: AgentId.Main, name: 'LobsterAI', workingDirectory: root, description: '', identity: '', systemPrompt: '',
  model: '', modelSelectionMode: AgentModelSelectionMode.Inherit, thinkingLevel: '', icon: '', skillIds: [],
  subagentCollaborationMode: SubagentCollaborationMode.Disabled, subagentAllowAgentIds: [], enabled: true, pinned: false,
  sortOrder: null, isDefault: true, source: AgentSource.Custom, presetId: '', createdAt: 0, updatedAt: 0,
};
const json = (value: unknown, status = 200) => Response.json(value, { status });
const post = (value: unknown) => ({ method: 'POST', body: JSON.stringify(value) });
const unsupported = () => json({ code: AgentError.InvalidInput }, 400);

// Translate only explicit local-web operations. Never forward a local URL, filesystem root,
// model credential or unrestricted process-control request to the enterprise gateway.
export async function enterpriseRequest(host: EnterpriseHost, path: string, init: RequestInit = {}): Promise<Response> {
  if (path.startsWith('/api/files/') || path.startsWith('/api/office/')) return enterpriseFiles(host, path, init);
  const data = typeof init.body === 'string' ? JSON.parse(init.body) : {};
  const read = !init.method || init.method === 'GET';
  if (path === WORKSPACES_ROUTE && read) return json({ agents: [agent], defaultDirectory: root });
  if (path === AgentRoute.Sessions || path === AgentRoute.Config) {
    if (!read) return unsupported();
    return json({ configured: true, engine: AgentEngine.Dsh, baseUrl: location.origin + '/v1',
      model: host.model, models: [host.model], hasKey: true,
      sessions: path === AgentRoute.Sessions ? (await catalog(host)).sessions : [] });
  }
  if (path === AgentRoute.Permission) return json(data.preset ? { ok: false } : {
    ok: true, preset: DEFAULT_DSH_PERMISSION_PRESET, defaultPreset: DEFAULT_DSH_PERMISSION_PRESET,
  });
  if (path === AgentRoute.MemoryEnabled && read) return json({ enabled: false });
  if (path === AgentRoute.Skills && data.action === SkillAction.KitList) return json({ success: true, installed: {} });
  if (path === AgentRoute.Skills || path === McpRoute.List || path === McpRoute.Enabled || path === McpRoute.Delete) {
    const list = async (): Promise<ExtensionItem[]> => host.agent ? (await host.request(Route.extensions)).json() : [];
    let items = await list();
    const skill = path === AgentRoute.Skills;
    if (!read) {
      const kind = skill ? Extension.skill : Extension.mcp;
      const item = items.find(i => i.kind === kind && i.name === data.id && i.installed);
      if (!item || item.fixed || item.outdated) return unsupported();
      const remove = skill ? data.action === SkillAction.Delete : path === McpRoute.Delete;
      if (!remove && (!(skill ? data.action === SkillAction.SetEnabled : path === McpRoute.Enabled) ||
          typeof data.enabled !== 'boolean')) return unsupported();
      const action = remove ? ExtensionAction.remove : data.enabled ? ExtensionAction.enable : ExtensionAction.disable;
      await host.request(Route.extensions, post({ kind, action, name: item.name, revision: item.revision }));
      items = await list();
    }
    if (!skill) return json({ servers: items.filter(i => i.kind === Extension.mcp && i.installed).map(i => ({
      id: i.name, name: i.name, description: i.description, enabled: i.enabled, ready: i.enabled && !i.outdated,
      transportType: i.transport === WebMcpTransport.Sse || i.transport === WebMcpTransport.Stdio ? i.transport : WebMcpTransport.Http,
      isBuiltIn: true, createdAt: 0, updatedAt: 0,
    })) });
    return json({ skills: items.filter(item => item.kind === Extension.skill && item.installed).map(item => ({
      ...item, id: item.name, updatedAt: 0, isOfficial: false, isBuiltIn: false, canDisable: !item.fixed,
      skillPath: '', prompt: '', modelInvocable: item.enabled, userInvocable: item.enabled,
    })) });
  }
  if (path.startsWith('/api/tasks/')) return enterpriseTasks(host, path, data, init);
  if (path === AgentRoute.Subagents) return json({ success: true, subagents: [], sessions: [] });

  if (path === AgentRoute.Advanced) {
    if (data.action === Command.PermissionList) return json({ items: [] });
    if (data.action === Command.GetMessageEdit) return json({ success: true });
    if (data.action === Command.SearchSessionContent) {
      const query = encodeURIComponent(String(data.query).slice(0, 128));
      return host.request(Route.sessions + '?matches=1&q=' + query);
    }
    if (data.action === Command.ForkSession && /^[a-f0-9-]{36}$/.test(data.sessionId)) {
      const row = await transcript(host, data.sessionId);
      const index = data.forkedFromMessageId
        ? Number(String(data.forkedFromMessageId).match(new RegExp('^' + row.id + '-(\\d+)$'))?.[1]) : row.totalMessages - 1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= row.totalMessages || row.running) return unsupported();
      const turn = Math.floor(index / 2) + 1;
      const fork = await (await host.request(Route.fork, post({ id: row.id, turn }))).json();
      return json({ success: true, forkId: fork.id });
    }
  }
  if (path === AgentRoute.Submission) {
    const key = String(data.submissionId).replace(/-/g, '');
    const result = await host.request(Route.submissions, { headers: { 'Idempotency-Key': key } });
    const item = await result.json();
    return json({ sessionId: item.session, state: Receipt.Accepted });
  }
  const id = /^\/api\/agent\/sessions\/([a-f0-9-]{36})(?:\/\w+)?$/.exec(path)?.[1];
  if (!id) return unsupported();
  if (path === AgentRoute.Session(id)) {
    if (read) return json(await transcript(host, id));
    if (init.method === 'DELETE') {
      await host.request(Route.sessions + '/' + id, { method: 'DELETE' });
      return json({ success: true });
    }
    if (init.method === 'PATCH' && (typeof data.title === 'string' || typeof data.pinned === 'boolean')) {
      return host.request(Route.sessions + '/' + id, post({ title: data.title, pinned: data.pinned }));
    }
  }
  if (path === AgentRoute.Stop(id)) {
    await stopChat(host, id);
    return json({ success: true });
  }
  if (path === AgentRoute.Steer(id)) {
    const run = pendingChat(id)?.run;
    if (!run) return unsupported();
    await host.request(Route.runs + '/' + run + '/' + Action.guidance, {
      ...post({ text: data.text }), headers: { 'Idempotency-Key': data.clientSteerId },
    });
    return json({ success: true, status: CoworkSteerStatus.Accepted, clientSteerId: data.clientSteerId });
  }
  return unsupported();
}
