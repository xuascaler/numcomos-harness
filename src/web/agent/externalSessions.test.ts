import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, onTestFinished, test, vi } from 'vitest';

import { CoworkSideChatStore } from '../../main/coworkSideChatStore';
import { DshDurableEventType as EventType } from '../../main/libs/agentEngine/dshExternalEventTranslator';
import type { DshRuntimeAdapter } from '../../main/libs/agentEngine/dshRuntimeAdapter';
import type { DshHostManager } from '../../main/libs/dsh/dshHostManager';
import { AgentId } from '../../shared/agent/constants';
import { CoworkSessionSource, CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { DshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import type { WorkspaceAgent } from '../workspaces/constants';
import { attachSubagents } from '../workspaces/delegation';
import { bindAdvancedStore } from './advancedStore';
import { AgentRole } from './constants';
import type { WebCoordinator } from './coordinator';
import { WebExternalSessions } from './externalSessions';
import { SessionStore } from './store';

const NativeEvent = { Added: 'remote:api-session/added', Activity: 'remote:api-session/activity', Connected: 'connected' } as const;
function turn(seq = 1) {
  return [
    { event: { seq, type: EventType.UserMessage, time: 2000 + seq, data: {
      source: { kind: AgentRole.User }, message: { content: 'Question ' + seq },
    } } },
    { event: { seq: seq + 1, type: EventType.AssistantMessage, time: 2001 + seq, data: { message: { content: 'Answer ' + seq } } } },
    { event: { seq: seq + 2, type: EventType.TurnEnd, time: 2002 + seq, data: { reason: { kind: Status.Completed } } } },
  ];
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'web-external-dsh-'));
  const project = join(home, 'project');
  const expert = join(project, 'expert');
  const profiles = [
    { id: AgentId.Main, workingDirectory: project, enabled: true },
    { id: 'specialist', workingDirectory: expert, enabled: true },
  ] as WorkspaceAgent[];
  const records = turn();
  const client = Object.assign(new EventEmitter(), {
    listSessions: vi.fn(async () => ({ items: [] as object[] })),
    getSessionEvents: vi.fn(async () => ({ records, hasMore: false })),
    renameSession: vi.fn(async () => ({ seq: 6 })),
    cancelSession: vi.fn(async () => ({ accepted: true })),
  });
  const remove = vi.fn(async () => ({}));
  const host = {
    isReady: () => true, getClient: () => client, setSubagentBindingHandler: vi.fn(), deleteSessionFiles: remove,
  } as unknown as DshHostManager;
  const notify = vi.fn();
  const external = new WebExternalSessions(notify);
  const open = (agentId: string) => {
    const store = new SessionStore(project, {
      coordinator: { external } as WebCoordinator,
      agentId, dataDir: home, listAgents: () => profiles, workingDirectoryFor: id => profiles.find(profile => profile.id === id)!.workingDirectory!,
      resolveCwd: cwd => { if (!cwd.startsWith(project)) throw new Error('Outside project'); return cwd; },
    });
    attachSubagents(store, host);
    bindAdvancedStore(store.db);
    new CoworkSideChatStore(store.db);
    const active = vi.fn(() => false);
    const adapter = {
      setExternalSessionSync: vi.fn(), isLocallyActiveTurn: active, isInternalDshSession: () => false,
      registerDshSessionMapping: vi.fn(),
    } as unknown as DshRuntimeAdapter;
    external.register(store, adapter, host);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      external.unregister(adapter);
      store.close();
    };
    onTestFinished(close);
    return { store, active, close };
  };
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return { external, notify, project, expert, profiles, client, records, open, remove };
}

test('opening a new Agent during a live native turn preserves the active status and following stream', async () => {
  const { external, expert, client, records, open } = fixture();
  const main = open(AgentId.Main);
  const resume = Promise.withResolvers<void>();
  Object.assign(client, {
    async *followSession() {
      yield { type: 'snapshot', header: { cwd: expert }, records: [records[0]] };
      await resume.promise;
      for (const record of records.slice(1)) yield { type: 'event', ...record };
    },
  });
  external.attach();
  client.emit(NativeEvent.Added, { sessionId: 'live', running: true, cwd: expert });
  await vi.waitFor(() => expect(external.lookup('live')).toBeDefined());
  const { id } = external.lookup('live')!;
  const second = open('specialist');
  main.close();
  expect(external.isFollowing(id)).toBe(true);
  expect(second.store.row(id)?.status).toBe(Status.Running);
  expect(second.store.messages(id).map(item => item.content)).toEqual(['Question 1']);
  second.active.mockReturnValue(true);
  expect(await external.stop(id)).toBe(false);
  second.active.mockReturnValue(false);
  expect(await external.stop(id)).toBe(true);
  expect(client.cancelSession).toHaveBeenCalledWith('live');
  expect(second.store.row(id)?.status).toBe(Status.Running);
  resume.resolve();
  await vi.waitFor(() => expect(second.store.row(id)?.status).toBe(Status.Completed));
  expect(await external.stop(id)).toBe(false);
  expect(client.cancelSession).toHaveBeenCalledTimes(1);
  expect(second.store.messages(id).map(item => item.content)).toEqual(['Question 1', 'Answer 1']);
});

test('one DSH listener imports unopened Agent sessions and survives loss of the first Agent', async () => {
  const { external, notify, expert, profiles, client, records, open } = fixture();
  const main = open(AgentId.Main);
  main.store.defaultPreset = DshPermissionPreset.ReadOnly;
  client.listSessions.mockResolvedValue({ items: [
    { sessionId: 'native', cwd: expert, updatedAt: 2100, projections: { values: { title: 'External' } } },
    { sessionId: 'child', cwd: expert, parentSessionId: 'native' },
  ] });
  external.attach();
  external.attach();
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  const { id } = external.lookup('native')!;
  expect(external.lookup('native')).toEqual({ id, agentId: 'specialist', cwd: expert, permissionPreset: DshPermissionPreset.ReadOnly });
  expect(main.store.list()).toEqual([]);
  expect(notify).toHaveBeenCalledWith('specialist', id);
  const second = open('specialist');
  expect(second.store.list()).toMatchObject([{ source: CoworkSessionSource.DshExternal, title: 'External', updatedAt: 2100 }]);
  expect(second.store.getSession(id)?.claudeSessionId).toBe('dsh:native');
  expect(second.store.messages(id).map(item => item.content)).toEqual(['Question 1', 'Answer 1']);
  main.close();
  expect(client.listenerCount(NativeEvent.Added)).toBe(1);
  records.push(...turn(4));
  client.emit(NativeEvent.Activity, 'native', 3000);
  await vi.waitFor(() => expect(second.store.messages(id)).toHaveLength(4));
  await external.reconcile(id);
  expect(second.store.messages(id)).toHaveLength(4);
  external.rename(id, 'Updated');
  await vi.waitFor(() => expect(client.renameSession).toHaveBeenCalledWith('native', 'Updated'));
  profiles[1].enabled = false;
  expect(external.lookup('native')).toBeUndefined();
  second.close();
  expect(client.listenerCount(NativeEvent.Added)).toBe(0);
  expect(main.store.db.open).toBe(false);
});

test('keeps private, scheduled and local turns isolated and rejects approval for an unavailable folder', async () => {
  const { external, project, client, open } = fixture();
  const { store, active } = open(AgentId.Main);
  for (const id of ['private', 'scheduled', 'active']) {
    store.create(id, id, project, id === 'scheduled' ? id : undefined);
    store.updateSession(id, { claudeSessionId: 'dsh:' + id });
  }
  store.db.prepare('UPDATE sessions SET imPlatform=? WHERE id=?').run('mock', 'private');
  active.mockReturnValue(true);
  external.attach();
  for (const sessionId of ['private', 'scheduled', 'active']) client.emit(NativeEvent.Added, { sessionId, cwd: project });
  client.emit(NativeEvent.Added, { sessionId: 'missing', cwd: '/missing' });
  await vi.waitFor(() => expect(store.list()).toHaveLength(4));
  expect(client.getSessionEvents).toHaveBeenCalledTimes(1);
  for (const id of ['missing', 'scheduled', 'private']) expect(external.lookup(id)).toBeUndefined();
  expect(external.lookup('active')?.cwd).toBe(project);
});

test('preserves the local history watermark and does not revive deleted journals on reconnect', async () => {
  const { external, open, project, records, client, remove } = fixture();
  const first = open(AgentId.Main);
  first.store.create('local', 'Local', project);
  first.store.updateSession('local', { claudeSessionId: 'dsh:existing' });
  first.store.addMessage('local', { type: AgentRole.Assistant, content: 'Old', metadata: { dshSessionId: 'dsh:retired', seq: 99 } }, 1000);
  first.store.addMessage('local', { type: AgentRole.Assistant, content: 'Original', metadata: { seq: 3 } }, 2000);
  first.close();
  const second = open(AgentId.Main);
  records.push(...turn(4));
  client.listSessions.mockResolvedValue({ items: [{ sessionId: 'retired', cwd: project }, { sessionId: 'existing', cwd: project }] });
  external.attach();
  await vi.waitFor(() => expect(second.store.messages('local').map(message => message.content)).toEqual([
    'Old', 'Original', 'Question 4', 'Answer 4',
  ]));
  external.remove('local');
  await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('existing'));
  client.emit(NativeEvent.Connected);
  await vi.waitFor(() => expect(client.listSessions).toHaveBeenCalledTimes(2));
  expect(second.store.list()).toHaveLength(0);
  expect(client.getSessionEvents).toHaveBeenCalledTimes(1);
  second.close();
  const reopened = open(AgentId.Main);
  external.attach();
  await vi.waitFor(() => expect(client.listSessions).toHaveBeenCalledTimes(3));
  expect(reopened.store.list()).toHaveLength(0);
  expect(client.getSessionEvents).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
});
