import { chmodSync, mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { t } from '../../main/i18n';
import { DshChannelsBridge, type DshChannelStatusItem } from '../../main/im/dshChannelsBridge';
import { canManageImPlatform } from '../../main/im/imConfigOwnership';
import { IMGatewayManager } from '../../main/im/imGatewayManager';
import {
  approvePairingCode, listPairingRequests, readAllowFromStore, rejectPairingRequest, requestPopoPairing,
} from '../../main/im/imPairingStore';
import type { DshHostManager } from '../../main/libs/dsh/dshHostManager';
import { buildDshImChannelInstances } from '../../main/libs/dsh/dshImConfigTranslator';
import { AgentId } from '../../shared/agent/constants';
import {
  DSH_CHANNELS_READY_EVENT, DSH_POPO_PAIRING_EVENT, DSH_PROFILE_DIR_NAME, RetainedImPlatform as Platform,
} from '../../shared/dshEngine/hostConstants';
import { IM_ROUTE, ImMethod as Method } from './constants';
import type { createInbox, InboundServices } from './inbound';
import { createOnboarding } from './onboarding';
import { channelOptions, conversations, enabledInstance, rememberRecipient, requireEnabled } from './recipients';
import type { ImSessionChange } from './sessions';
import { configPatch, field, liveStatus, platform, record, requestedSync, updateInstance } from './settings';

const Inbound = 'inbound';
const methods = new Set<string>(Object.values(Method));
const ok = { success: true };
const headers = { 'cache-control': 'no-store' };

export interface WebImOptions {
  dataDir: string;
  host: Pick<DshHostManager, 'isReady' | 'getClient' | 'getStatus' | 'setChannelEventHandler'>;
  start: () => Promise<void>;
  channelsBundleDir: string;
  cwd: (agentId: string) => string;
  dshSessions?: () => ImSessionChange[];
  inbox?: (id: string) => ReturnType<typeof createInbox>;
}

export function createImApi({ dataDir, host, start, channelsBundleDir, cwd, inbox, dshSessions }: WebImOptions) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'im.sqlite');
  const db = new Database(file);
  chmodSync(file, 0o600);
  // Original IM route queries join cowork_sessions for agent identity and
  // group titles. Keep a minimal routing index, not a second transcript.
  db.exec(`CREATE TABLE IF NOT EXISTS cowork_sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)`);
  const changes = new Map<string, ImSessionChange>();
  function publish(change: ImSessionChange, title: string) {
    if (closed) return;
    const previous = changes.get(change.id);
    if (!previous) {
      db.prepare('INSERT OR REPLACE INTO cowork_sessions (id,agent_id,title) VALUES(?,?,?)')
        .run(change.id, change.agentId, title);
    }
    changes.delete(change.id);
    changes.set(change.id, { ...change, updatedAt: Math.max(Date.now(), (previous?.updatedAt || 0) + 1) });
    if (changes.size > 200) changes.delete(changes.keys().next().value!);
  }
  const profile = join(dataDir, DSH_PROFILE_DIR_NAME);
  const bridge = new DshChannelsBridge({ hostManager: host });
  const manager = new IMGatewayManager(db, {
    getDshChannelsBridge: () => bridge,
    ensureOpenClawGatewayReady: start,
  });
  const store = manager.getIMStore();
  let closed = false;
  let pending = Promise.resolve();

  function configured() {
    const instances = buildDshImChannelInstances({ imConfig: { ...manager.getConfig() }, userDataDir: dataDir });
    return instances.filter(item => item.enabled).flatMap(item => {
      // Disabled/deleted Agents cannot receive a bot by implicit reassignment.
      try {
        const config: Record<string, unknown> = { ...item.config, requireHostRouting: true };
        return [{ ...item, config, cwd: cwd(item.agentId || AgentId.Main) }];
      } catch { return []; }
    });
  }

  // One host owns all connections. A restart rehydrates only saved, enabled bots.
  // UI autosave may stage partial credentials before the Settings Save button.
  let applied = configured();
  function sync() {
    const requested = configured();
    const operation = pending.then(async () => {
      if (closed) return;
      const previous = applied;
      applied = requested;
      if (!requested.length && (!previous.length || !host.isReady())) return;
      if (!host.isReady()) await start();
      if (closed) return;
      const result = await bridge.syncInstances(requested);
      if (result.errors.length) throw new Error(t('imChannelEnabledNotConnected'));
    });
    pending = operation.catch(() => {});
    return operation;
  }

  host.setChannelEventHandler(payload => {
    if (closed) return { handled: true, instances: [] };
    if (payload.type === DSH_CHANNELS_READY_EVENT) return { instances: applied };
    if (payload.type === DSH_POPO_PAIRING_EVENT) {
      const entry = applied.find(item => item.platform === Platform.Popo && item.instanceId === payload.instanceId);
      if (entry?.config.dmPolicy !== 'pairing' || typeof payload.senderId !== 'string' || !payload.senderId) {
        return { approved: false };
      }
      const result = requestPopoPairing(entry.instanceId, payload.senderId, profile);
      return { approved: result.approved, message: result.code ? t('imPopoPairingPrompt', { code: result.code }) : undefined };
    }
    if (payload.type === Inbound) {
      try {
        const match = db.transaction(() => rememberRecipient(store, applied, payload))();
        if (match && inbox) {
          const { event, instance } = match;
          const id = instance.agentId || AgentId.Main;
          const saved = requireEnabled(configured(), instance.platform, instance.instanceId);
          if (saved.instanceId === instance.instanceId && (saved.agentId || AgentId.Main) === id) {
            // Route only through the bound Agent. Ignore cwd hints in the
            // incoming payload and let the driver poll while the turn runs.
            inbox(id).receive({ ...event, agentId: id, cwd: cwd(id) }, servicesFor(id));
          }
        }
      } catch {
        console.error('[WebIM] Could not route the inbound conversation');
      }
      // A rejected event must not fall through to a host-local, unbound prompt.
      return { ok: true, handled: true };
    }
    return { ok: true };
  });
  if (applied.length) void sync().catch(() => console.warn('[WebIM] Could not restore all configured channel connections'));

  const channelsBridge = {
    async sendProactiveMessage(params: Parameters<DshChannelsBridge['sendProactiveMessage']>[0]) {
      await pending;
      if (closed) throw new Error(t('imChannelNotEnabled'));
      const target = requireEnabled(applied, params.platform, params.instanceId);
      if (!host.isReady()) await sync();
      await pending;
      if (closed) throw new Error(t('imChannelNotEnabled'));
      const current = requireEnabled(applied, target.platform, target.instanceId);
      const saved = requireEnabled(configured(), current.platform, current.instanceId);
      if (target.instanceId !== current.instanceId || saved.instanceId !== current.instanceId) {
        throw new Error(t('imChannelNotEnabled'));
      }
      return bridge.sendProactiveMessage({ ...params, platform: current.platform, instanceId: current.instanceId });
    },
  };

  function servicesFor(agentId: string): InboundServices {
    function verify(platform: string, instanceId?: string) {
      if (closed) throw new Error(t('imChannelNotEnabled'));
      for (const list of [applied, configured()]) {
        const entry = requireEnabled(list, platform, instanceId);
        if (entry.instanceId !== instanceId || (entry.agentId || AgentId.Main) !== agentId) {
          throw new Error(t('imChannelNotEnabled'));
        }
      }
    }
    return {
      imStore: store, publish, bridge,
      getWeixinOwnerUserId: instanceId => {
        const userId = applied.find(item => item.platform === Platform.Weixin && item.instanceId === instanceId)?.config.userId;
        return typeof userId === 'string' ? userId : undefined;
      },
      sendReply: async params => {
        await pending;
        verify(params.platform, params.instanceId);
        return bridge.sendProactiveMessage(params);
      },
      replyFeedback: async params => {
        verify(params.platform, params.instanceId);
        return bridge.replyFeedback(params);
      },
    };
  }
  function forgetSession(id: string) {
    changes.delete(id);
    db.prepare('DELETE FROM cowork_sessions WHERE id=?').run(id);
    store.deleteSessionMappingByCoworkSessionId(id);
  }

  const authorize = createOnboarding(manager, sync);

  async function invoke(method: Method, args: unknown[]) {
    const [first, second, third] = args;
    switch (method) {
      case Method.ListImSessions:
        return { ...ok, imSessions: [...changes.values()], ...(dshSessions && { dshSessions: dshSessions() }) };
      case Method.GetConfig:
        return { ...ok, config: manager.getConfig() };
      case Method.SetConfig:
        db.transaction(() => manager.setConfig(configPatch(first)))();
        if (requestedSync(second)) await sync();
        return ok;
      case Method.SyncConfig:
        await sync();
        return ok;
      case Method.GetStatus: {
        const statuses: DshChannelStatusItem[] = host.isReady() && applied.length ? (await bridge.listStatus()).statuses : [];
        return { ...ok, status: liveStatus(manager, statuses) };
      }
      case Method.StartGateway:
      case Method.StopGateway: {
        const key = platform(first);
        const enabled = method === Method.StartGateway;
        if (key === Platform.Weixin) store.setWeixinConfig({ enabled });
        // As on desktop, multi-instance switches set individual enabled flags
        // in the form before requesting synchronization for the whole platform.
        await sync();
        return ok;
      }
      case Method.TestGateway:
        return { ...ok, result: await manager.testGateway(platform(first), second ? configPatch(second) : undefined) };
      case Method.GetLocalIp:
        return Object.values(networkInterfaces()).flat().find(ip => ip?.family === 'IPv4' && !ip.internal)?.address ?? '127.0.0.1';
      case Method.GetOpenClawConfigSchema:
        return { ...ok, result: await manager.getOpenClawConfigSchema() };
      case Method.ListPairingRequests:
      case Method.ApprovePairingCode:
      case Method.RejectPairingRequest: {
        const channel = field(first);
        if (!canManageImPlatform(manager.getConfig(), channel, manager.canUseInstance)) throw new Error(t('imUnknownPlatform'));
        if (method === Method.ListPairingRequests) {
          return { ...ok, requests: listPairingRequests(channel, profile), allowFrom: readAllowFromStore(channel, profile) };
        }
        const approve = method === Method.ApprovePairingCode;
        const entry = (approve ? approvePairingCode : rejectPairingRequest)(channel, field(second), profile);
        if (!entry) throw new Error(t('imConfigIncomplete'));
        if (approve) await sync();
        return ok;
      }
      case Method.ListChannels:
        return { ...ok, channels: channelOptions(store, applied) };
      case Method.ListChannelConversations: {
        const selector = third ?? second;
        const entry = enabledInstance(applied, field(first), selector ? field(selector) : undefined);
        return { ...ok, conversations: conversations(store, entry) };
      }
      default: {
        const login = await authorize(method, args);
        if (login) return login;
        const { sync: apply, ...result } = db.transaction(() => updateInstance(manager, method, args))();
        if (apply) await sync();
        return result;
      }
    }
  }

  async function handle(request: Request) {
    const input: unknown = request.method === 'POST' && new URL(request.url).pathname === IM_ROUTE
      ? await request.json().catch((): null => null) : null;
    if (closed || !record(input) || typeof input.method !== 'string' || !methods.has(input.method) || !Array.isArray(input.args)) {
      return Response.json({ success: false, error: t('imConfigIncomplete') }, { status: 400, headers });
    }
    try {
      const result = await invoke(input.method as Method, input.args);
      return Response.json(result, { headers });
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : t('imChannelEnabledNotConnected');
      return Response.json({ success: false, error, message: error }, { headers });
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    await manager.stopAll();
    await pending;
    if (host.isReady() && applied.length) await bridge.syncInstances([]).catch(() => {});
    host.setChannelEventHandler(null);
    db.close();
  }

  return { handle, close, channelsBridge, channelsBundleDir, forgetSession, sync, manager, active: () => configured().length > 0 };
}
