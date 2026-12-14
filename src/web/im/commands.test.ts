import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { expect, test, vi } from 'vitest';

import { CoworkSystemMessageKind } from '../../common/coworkSystemMessages';
import { t } from '../../main/i18n';
import { DshImInboundHandler } from '../../main/im/dshImInboundHandler';
import { buildImCommandReceiptKey } from '../../main/im/imCommandReceiptStore';
import { IMStore } from '../../main/im/imStore';
import { imAutomationSourceId } from '../../main/remote/automationOwnership';
import { AgentModelSelectionMode as Selection } from '../../shared/agent/constants';
import { DshPermissionPreset as Preset, RetainedImPlatform } from '../../shared/dshEngine/hostConstants';
import { ImCommandAllowPolicy, ImSlashCommand } from '../../shared/im/commands';
import { updateConfig } from '../agent/config';
import { AgentRole } from '../agent/constants';
import { SessionStore } from '../agent/store';
import { createImCommands } from './commands';
import { WEB_MODEL_PROVIDER, webModelId } from './model';
import { imSessions } from './sessions';

const platform = RetainedImPlatform.Telegram;
const instanceId = 'helper';
const agentId = 'expert';
const senderId = 'admin';

function fixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); CREATE TABLE cowork_sessions(id TEXT PRIMARY KEY, title TEXT, agent_id TEXT)');
  const config = { baseUrl: 'http://localhost', model: 'main-model', apiKey: 'fixture-key', models: ['vendor/code', 'main-model'] };
  const agent = { id: agentId, name: 'Analyst', enabled: true, model: 'agent-model', modelSelectionMode: Selection.Explicit };
  const dataDir = mkdtempSync(join(tmpdir(), 'web-im-command-'));
  const store = new SessionStore(dataDir, { dataDir, agentId, getAgent: () => agent });
  store.db.exec('CREATE TABLE cowork_sessions (id TEXT PRIMARY KEY, agent_id TEXT, title TEXT, updated_at INTEGER)');
  const overrides = vi.spyOn(store, 'setModelOverride');
  const permissions = vi.fn(async (preset: Preset, id: string, check: () => void) => {
    check();
    store.updateSession(id, { permissionPreset: preset });
  });
  const runtime = Object.assign(new EventEmitter(), {
    startSession: vi.fn(async () => {}), continueSession: vi.fn(async () => {}),
    stopSession: vi.fn(), stopAllSessions: vi.fn(), respondToPermission: vi.fn(),
    isSessionActive: () => false, getSessionConfirmationMode: (): null => null,
  });
  const replies: string[] = [];
  const create = (boundAgentId = agentId) => {
    const imStore = new IMStore(db);
    const { coworkStore, notifySessionsChanged } = imSessions(store, imStore, vi.fn());
    const commands = createImCommands({
      notifySessionsChanged,
      agentId: boundAgentId, imStore, coworkStore, getConfig: () => config,
      listAgents: () => [agent, { ...agent, id: 'disabled', model: 'disabled-model', enabled: false }],
      getPermissionPreset: id => (id && coworkStore.getSession(id)?.permissionPreset) || Preset.WorkspaceWrite,
      setPermissionPreset: permissions,
      setModelOverride: (id, ref) => store.setModelOverride(id, ref),
      deleteMessage: (id, messageId) => store.deleteMessage(id, messageId),
    });
    const handler = new DshImInboundHandler({
      ...commands, notifySessionsChanged, coworkStore, imStore, runtime, getDefaultCwd: () => '/tmp',
      sendReply: async ({ text }) => { replies.push(text); },
    });
    return {
      imStore, commands,
      send: async (text: string, messageId: string = randomUUID(), sender = senderId) => {
        await handler.enqueue({ platform, instanceId, agentId, senderId: sender, chatId: 'room', messageId, text });
        return replies.at(-1);
      },
    };
  };
  const close = () => {
    db.close();
    store.close();
    rmSync(dataDir, { force: true, recursive: true });
  };
  return { ...create(), restart: create, agent, config, store, permissions, overrides, runtime, close };
}

test('model commands use the live provider and preserve the net model change in the current transcript', async ({ onTestFinished }) => {
  const { send, store, config, overrides, runtime, close } = fixture();
  onTestFinished(close);
  const listing = await send('/model');
  expect(listing).toContain('agent-model');
  expect(listing).toContain('vendor/code');
  expect(listing).not.toContain('disabled-model');
  expect(listing).not.toContain(config.apiKey);
  expect(store.list()).toHaveLength(0);
  await send('/model 2');
  const [session] = store.list();
  expect(session.imPlatform).toBe(platform);
  expect(session.modelOverride).toBe(WEB_MODEL_PROVIDER + '/vendor/code');
  expect(webModelId(session.modelOverride!)).toBe('vendor/code');
  expect(webModelId('vendor/code')).toBe('vendor/code');
  expect(store.messages(session.id)).toHaveLength(0);
  store.addMessage(session.id, { type: AgentRole.User, content: 'Hi' });
  await send('/模型 main-model');
  await send('/model default');
  expect(store.row(session.id)?.modelOverride).toBe('');
  expect(store.messages(session.id)).toHaveLength(2);
  expect(store.messages(session.id)[1].metadata).toMatchObject({
    kind: CoworkSystemMessageKind.ModelChanged,
    modelChange: { previousModelRef: WEB_MODEL_PROVIDER + '/vendor/code', nextModelRef: WEB_MODEL_PROVIDER + '/agent-model' },
  });
  await send('/model vendor/code');
  expect(store.messages(session.id)).toHaveLength(1);
  config.models = [];
  await send('/model 2');
  expect(overrides).toHaveBeenCalledTimes(4);
  expect(await send('/status')).toContain('Analyst');
  expect(runtime.startSession).not.toHaveBeenCalled();
});

test('privileged commands respect bot-specific admin policy and replay saved receipts across handler restart', async ({ onTestFinished }) => {
  const { send, store, permissions, imStore, restart, close } = fixture();
  onTestFinished(close);
  imStore.setIMSettings({ commandPolicy: {
    allow: ImCommandAllowPolicy.Admins, admins: [platform + ':' + instanceId + '|' + senderId],
  } });
  expect(await send('/permission full', 'bad', 'outsider')).toBe(t('imCommandPermissionDenied'));
  expect(store.list()).toHaveLength(0);
  const first = await send('/权限 只读', 'ok');
  expect(permissions).toHaveBeenCalledWith(Preset.ReadOnly, store.list()[0].id, expect.any(Function));
  expect(await restart().send('/权限 只读', 'ok')).toBe(first);
  const key = buildImCommandReceiptKey(platform, instanceId, 'pending');
  imStore.getCommandReceiptStore().markPending(key, ImSlashCommand.Permission);
  expect(await restart().send('/permission full', 'pending')).toBe(t('imCommandInterrupted'));
  expect(permissions).toHaveBeenCalledTimes(1);
  expect(store.getSession(store.list()[0].id)?.permissionPreset).toBe(Preset.ReadOnly);
});

test('a disabled agent or foreign IM session cannot change permissions or select a model', async ({ onTestFinished }) => {
  const { send, store, agent, commands, permissions, overrides, restart, close } = fixture();
  onTestFinished(close);
  await send('/model main-model');
  const session = store.list()[0];
  const context = { sourceId: imAutomationSourceId(platform, instanceId) };
  const foreign = { sourceId: imAutomationSourceId(RetainedImPlatform.Feishu, instanceId) };
  await expect(commands.setPermissionPreset!(Preset.FullAccess, session.id, foreign)).rejects.toThrow(t('imCommandPermissionDenied'));
  store.create('local-chat', 'Local', store.root);
  await expect(commands.resetModelToDefault!('local-chat', context)).rejects.toThrow(t('imCommandPermissionDenied'));
  const other = restart('another-agent').commands;
  await expect(other.resetModelToDefault!(session.id, context)).rejects.toThrow(t('imCommandPermissionDenied'));
  await expect(other.setPermissionPreset!(Preset.FullAccess, session.id, context)).rejects.toThrow(t('imCommandPermissionDenied'));
  agent.enabled = false;
  await expect(commands.setPermissionPreset!(Preset.FullAccess, session.id, context)).rejects.toThrow(t('imCommandPermissionDenied'));
  await expect(commands.setPermissionPreset!(Preset.FullAccess, '', context)).rejects.toThrow(t('imCommandNoSession'));
  expect(permissions).not.toHaveBeenCalled();
  expect(overrides).toHaveBeenCalledTimes(1);
});

test('IM selects a duplicate model ID by its provider without exposing either credential', async ({ onTestFinished }) => {
  const { send, store, config, agent, close } = fixture();
  onTestFinished(close);
  const model = 'vendor/code';
  const provider = { baseUrl: 'https://example.test/v1', models: [{ id: model }] };
  agent.model = 'custom_0/' + model;
  Object.assign(config, updateConfig({ model, defaultProvider: 'custom_0', providers: {
    custom_0: { ...provider, apiKey: 'fixture-first' }, custom_1: { ...provider, apiKey: 'fixture-next' },
  } }));
  const listing = await send('/model');
  expect(listing).not.toContain('fixture-');
  await send('/model custom_1/' + model);
  expect(store.list()[0]?.modelOverride).toBe('custom_1/' + model);
});
