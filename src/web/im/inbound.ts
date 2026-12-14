import { join } from 'node:path';

import type { DshChannelsBridge } from '../../main/im/dshChannelsBridge';
import { type DshImInboundEvent, DshImInboundHandler, type DshImInboundHandlerDeps } from '../../main/im/dshImInboundHandler';
import { createFeishuHistoryToolProvider } from '../../main/im/feishuHistoryTool';
import type { IMStore } from '../../main/im/imStore';
import { findWeixinQuotedFiles } from '../../main/im/weixinFileReferences';
import { CoworkImageOriginalStore } from '../../main/libs/coworkImageOriginalStore';
import { transcribeImRecording } from '../media/voice';
import { createImCommands } from './commands';
import { imRuntime, type ImRuntimeOptions } from './runtime';
import { type ImSessionChange, imSessions } from './sessions';

export interface InboundServices extends Pick<DshImInboundHandlerDeps, 'sendReply' | 'replyFeedback' | 'getWeixinOwnerUserId'> {
  imStore: IMStore;
  bridge: DshChannelsBridge;
  publish: (change: ImSessionChange, title: string) => void;
}

function connect(options: ImRuntimeOptions, services: InboundServices) {
  const { store, harness, settings } = options;
  const { imStore, publish, sendReply, replyFeedback, getWeixinOwnerUserId } = services;
  const { agentId, listAgents, dataDir } = store.options;
  const { coworkStore, notifySessionsChanged } = imSessions(store, imStore, publish);
  const { runtime, stopAll, dispose, decideFromBrowser } = imRuntime(options, notifySessionsChanged);
  const { adapter } = harness;
  const images = new CoworkImageOriginalStore(join(dataDir, 'im-images'));
  // Shared routes and command receipts belong to the gateway. A quoted file
  // must come from the receiving agent's history, never another agent's DB.
  const routes: DshImInboundHandlerDeps['imStore'] = Object.create(imStore);
  routes.getWeixinQuotedFiles = (id, keys) => findWeixinQuotedFiles(store.db, id, keys);
  const handler = new DshImInboundHandler({
    coworkStore, runtime, imStore: routes, sendReply, replyFeedback, getWeixinOwnerUserId,
    getDefaultCwd: () => store.options.resolveCwd?.('') ?? store.root,
    notifySessionsChanged,
    transcribeVoice: attachment => transcribeImRecording(settings.config.media?.voice, attachment),
    persistInboundImage: (id, image) => images.persistInboundImage(id, image),
    ...createImCommands({
      agentId, imStore, coworkStore, notifySessionsChanged, getConfig: () => settings.config,
      listAgents: listAgents ?? (() => []),
      getPermissionPreset: id => adapter.getEffectivePermissionPreset(id),
      setPermissionPreset: async (preset, id, check) => {
        if (store.row(id)?.nativeId && !harness.host.isReady()) await harness.start();
        await adapter.setSessionPermissionPreset(preset, id, check);
      },
      setModelOverride: (id, ref) => store.setModelOverride(id, ref),
      deleteMessage: (id, messageId) => store.deleteMessage(id, messageId),
    }),
  });
  harness.im = {
    history: createFeishuHistoryToolProvider(id => handler.getFeishuHistory(id), () => services.bridge),
    resolvePopoGroup: (id, group) => handler.resolvePopoScheduleGroup(id, group),
  };
  return { handler, stopAll, decideFromBrowser, notifySessionsChanged, dispose() { handler.dispose(); dispose(); harness.im = undefined; } };
}

/** One queue and approval relay per bound agent, regardless of how many bots
 * are connected. The host must be free to receive approvals during inference. */
export function createInbox(options: ImRuntimeOptions) {
  const pending = new Set<Promise<void>>();
  let connection: ReturnType<typeof connect> | undefined;
  let closed = false;
  return {
    receive(event: DshImInboundEvent, services: InboundServices) {
      if (closed || options.isClosed() || event.agentId !== options.store.options.agentId) return;
      connection ??= connect({ ...options, isClosed: () => closed || options.isClosed() }, services);
      const task = connection.handler.enqueue(event);
      pending.add(task);
      void task.catch(() => console.error('[WebIM] Could not process inbound message'))
        .finally(() => pending.delete(task));
    },
    async decide(id: string, key: unknown, allow: unknown, result?: unknown) {
      return connection?.decideFromBrowser(id, key, allow, result).catch(() => false) ?? false;
    },
    notify(id: string) { connection?.notifySessionsChanged(id); },
    async close() {
      closed = true;
      if (!connection) return;
      await connection.stopAll();
      await Promise.allSettled([...pending]);
      connection.dispose();
      connection = undefined;
    },
  };
}
