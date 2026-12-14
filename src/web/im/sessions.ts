import { randomUUID } from 'node:crypto';

import type { CoworkSession } from '../../main/coworkStore';
import { t } from '../../main/i18n';
import { isRetainedImPlatform } from '../../main/im/dshChannelsBridge';
import type { DshImInboundCoworkStorePort } from '../../main/im/dshImInboundHandler';
import type { IMStore } from '../../main/im/imStore';
import { CoworkSessionStatusValue as Status } from '../../shared/cowork/constants';
import { type DshPermissionPreset, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import type { SessionStore } from '../agent/store';

export interface ImSessionChange {
  id: string;
  agentId: string;
  updatedAt: number;
  running: boolean;
  permissionPreset?: DshPermissionPreset | null;
  modelOverride?: string | null;
}

/** Keep only routing fields in the shared IM database. Conversation content
 * and native thread IDs stay in the bound agent's own chat database. */
export function imSessions(store: SessionStore, imStore: IMStore, publish: (change: ImSessionChange, title: string) => void) {
  const { db, options: { agentId, getAgent } } = store;
  function getSession(id: string): CoworkSession | null {
    const row = store.row(id);
    if (!row || row.scheduled) return null;
    const messages = store.messages(id);
    return {
      id, agentId, title: row.title, cwd: row.cwd || store.root, status: row.status ?? Status.Idle,
      pinned: !!row.pinned, createdAt: row.createdAt, updatedAt: row.updatedAt, imPlatform: row.imPlatform,
      scheduledTaskId: null, claudeSessionId: row.nativeId, modelOverride: row.modelOverride || '',
      executionMode: 'auto', systemPrompt: getAgent?.()?.systemPrompt ?? '', userQuestionsDisabled: true,
      permissionPreset: store.getSession(id, 0)?.permissionPreset, activeSkillIds: [],
      messages, totalMessages: messages.length, messagesOffset: 0,
    };
  }
  function notifySessionsChanged(id: string) {
    const row = store.row(id);
    if (!row) return;
    if (!row.imPlatform) {
      const platform = imStore.getSessionMappingByCoworkSessionId(id)?.platform.split(':')[0];
      if (!platform || !isRetainedImPlatform(platform)) return;
      db.prepare('UPDATE sessions SET imPlatform=? WHERE id=?').run(platform, id);
    }
    publish({ id, agentId, running: row.status === Status.Running, updatedAt: row.updatedAt,
      permissionPreset: parseDshPermissionPreset(row.permissionPreset) ?? store.defaultPreset, modelOverride: row.modelOverride }, row.title);
  }

  const coworkStore: DshImInboundCoworkStorePort = {
    getSession,
    agentOwnership: { canView: id => id === agentId && (!getAgent || !!getAgent()) },
    createSession(title, cwd, _prompt, _mode, _skills, owner, modelOverride) {
      if (owner !== agentId) throw new Error(t('imCommandPermissionDenied'));
      const id = randomUUID();
      store.runSessionTransaction(() => {
        store.create(id, title, store.options.resolveCwd?.(cwd) ?? store.root);
        if (modelOverride) store.setModelOverride(id, modelOverride);
      });
      return getSession(id)!;
    },
    addMessage: (id, message, timestamp) => store.addMessage(id, message, timestamp),
    updateSession(id, changes, update) {
      if (changes.title !== undefined) db.prepare('UPDATE sessions SET title=? WHERE id=?').run(changes.title, id);
      if (changes.claudeSessionId !== undefined || changes.status || changes.permissionPreset || update?.touchUpdatedAt !== false) {
        store.updateSession(id, {
          status: changes.status, claudeSessionId: changes.claudeSessionId,
          permissionPreset: changes.permissionPreset,
        });
      }
    },
  };
  return { coworkStore, notifySessionsChanged };
}
