import { afterEach, expect, test, vi } from 'vitest';

import { CoworkSystemMessageKind } from '../../common/coworkSystemMessages';
import { DshPermissionPreset, RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { AgentRole, AgentRoute } from '../../web/agent/constants';
import { IM_ROUTE, ImMethod } from '../../web/im/constants';
import { WEB_MODEL_PROVIDER } from '../../web/im/model';
import { AGENT_HEADER } from '../../web/workspaces/constants';
import { DSH_PERMISSION_PRESET_CHANGED_EVENT } from '../services/dshHost';
import { bindAgent } from './api';
import { claimSession } from './chatRecovery';
import { cowork, modelSession } from './coworkBridge';
import { imSessionEvents } from './imSessions';

vi.mock('./workspace', () => ({}));
vi.mock('./files', () => ({ errorMessage: (error: Error) => error.message }));
vi.mock('./sessionTools', () => ({ createSessionTools: () => ({}) }));

const initial = { id: 'inbound', agentId: 'analyst', updatedAt: 1, running: true, modelOverride: '' };
const modelOverride = WEB_MODEL_PROVIDER + '/vendor/special';
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  bindAgent(() => 'main');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function prepare() {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  return document;
}

test('the sidebar and the active view share scoped IM refreshes without superseding an open stream', async () => {
  const document = prepare();
  const origins = new Map<string, string>();
  const events = imSessionEvents(origins);
  const rows = [{ ...initial, permissionPreset: DshPermissionPreset.WorkspaceWrite as DshPermissionPreset }];
  const network = vi.fn(async (path: string, options: RequestInit) => {
    expect(path).toBe(IM_ROUTE);
    expect(JSON.parse(String(options.body))).toEqual({ method: ImMethod.ListImSessions, args: [] });
    return Response.json({ success: true, imSessions: rows });
  });
  vi.stubGlobal('fetch', network);
  const sidebar = vi.fn();
  const current = vi.fn();
  const model = vi.fn();
  cleanup.push(events.onSessionsChanged(sidebar), events.onSessionsChanged(current), events.onSessionModelOverrideChanged(model));
  await vi.advanceTimersByTimeAsync(0);
  expect(network).toHaveBeenCalledTimes(1);
  expect(sidebar).toHaveBeenCalledWith({ sessionIds: [initial.id] });
  expect(current).toHaveBeenCalledWith({ sessionIds: [initial.id] });
  expect(origins.get(initial.id)).toBe(initial.agentId);

  const watch = claimSession(initial.id);
  cleanup.push(watch.release);
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  bindAgent(() => initial.agentId, () => initial);
  const permission = vi.fn();
  target.addEventListener(DSH_PERMISSION_PRESET_CHANGED_EVENT, event => permission((event as CustomEvent).detail));
  rows[0] = { ...initial, updatedAt: 2, running: false, modelOverride, permissionPreset: DshPermissionPreset.ReadOnly };
  await vi.advanceTimersByTimeAsync(2_000);
  expect(current).toHaveBeenCalledTimes(1);
  expect(permission).toHaveBeenCalledWith({ sessionId: initial.id, preset: DshPermissionPreset.ReadOnly });
  watch.release();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(model).toHaveBeenCalledWith({ sessionId: initial.id, modelOverride });
  expect(current).toHaveBeenCalledTimes(2);

  rows[0] = { ...rows[0], agentId: 'another', permissionPreset: DshPermissionPreset.FullAccess };
  await vi.advanceTimersByTimeAsync(2_000);
  expect(origins.get(initial.id)).toBe(initial.agentId);
  expect(permission).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledTimes(2);
  rows.length = 0;
  document.hidden = true;
  const count = network.mock.calls.length;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(network).toHaveBeenCalledTimes(count);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(current).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenCalledTimes(count + 1);
});

test('returning from DSH updates the owning agent and active chat without duplicating IM changes', async () => {
  const document = prepare();
  const origins = new Map<string, string>();
  const events = imSessionEvents(origins);
  const current = vi.fn();
  const switched = vi.fn();
  const row = { ...initial, id: 'external', running: false };
  const imSessions = [{ ...row }];
  const dshSessions = [{ ...row, updatedAt: 2 }];
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ success: true, imSessions, dshSessions })));
  bindAgent(() => 'main', () => row);
  cleanup.push(events.onSessionsChanged(current), events.onSessionModelOverrideChanged(switched));
  await vi.advanceTimersByTimeAsync(0);
  expect(origins.get(row.id)).toBe(row.agentId);
  expect(current).toHaveBeenCalledWith({ sessionIds: [row.id] });

  document.hidden = true;
  dshSessions[0] = { ...row, updatedAt: 3, modelOverride };
  dshSessions.push({ ...row, id: 'dsh-only', agentId: 'other' });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(current).toHaveBeenCalledTimes(1);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(current).toHaveBeenLastCalledWith({ sessionIds: [row.id, 'dsh-only'] });
  expect(origins.get('dsh-only')).toBe('other');
  expect(switched).toHaveBeenCalledWith({ sessionId: row.id, modelOverride });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(current).toHaveBeenCalledTimes(2);
});

test('an unsubscribed tab ignores a delayed IM index response', async () => {
  prepare();
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', () => pending);
  const origins = new Map<string, string>();
  const notify = vi.fn();
  const stop = imSessionEvents(origins).onSessionsChanged(notify);
  stop();
  resolve(Response.json({ success: true, imSessions: [initial] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(notify).not.toHaveBeenCalled();
  expect(origins.size).toBe(0);
});

test('IM history uses the bound agent, structured channel and native model and reset messages', async () => {
  prepare();
  const reset = { role: AgentRole.System, content: '', metadata: { kind: CoworkSystemMessageKind.SessionReset } };
  const saved = { ...initial, title: '[微信] test', running: false, imPlatform: RetainedImPlatform.Weixin,
    messages: [reset], modelOverride: '' };
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === IM_ROUTE) return Response.json({ success: true, imSessions: [initial] });
    const id = new Headers(init.headers).get(AGENT_HEADER);
    if (path !== AgentRoute.Session(initial.id)) return Response.json({ ...saved, id: 'local', imPlatform: null });
    requests.push(String(id));
    if (init.method === 'PATCH') {
      saved.modelOverride = JSON.parse(String(init.body)).modelOverride;
      return Response.json({ ok: true });
    }
    return Response.json(saved);
  });
  cleanup.push(cowork.onSessionsChanged(vi.fn()));
  await vi.advanceTimersByTimeAsync(0);
  const { session } = await cowork.getSession(initial.id);
  expect(session).toMatchObject({ agentId: initial.agentId, imPlatform: saved.imPlatform,
    messages: [{ type: AgentRole.System, metadata: reset.metadata }] });
  expect((await cowork.remoteManaged(initial.id)).remoteManaged).toBe(true);
  const result = await modelSession.patch({ sessionId: initial.id, patch: { model: 'openai/vendor/special' } });
  expect(result.session?.modelOverride).toBe(modelOverride);
  expect(requests).toEqual([initial.agentId, initial.agentId, initial.agentId]);
  await cowork.getSession('local');
  expect((await cowork.remoteManaged('local')).remoteManaged).toBe(false);
});
