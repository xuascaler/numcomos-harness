import { CoworkSystemMessageKind } from '../../common/coworkSystemMessages';
import type { CoworkSession } from '../../main/coworkStore';
import { t } from '../../main/i18n';
import type { DshImInboundCommandDeps, DshImInboundCoworkStorePort } from '../../main/im/dshImInboundHandler';
import type { ImCommandExecutionContext } from '../../main/im/imCommandRouter';
import { buildImModelCatalogEntries, type ImEffectiveModelInfo, ImModelSourceKind } from '../../main/im/imModelCatalog';
import type { IMStore } from '../../main/im/imStore';
import { assertImCommandSessionActor, imAutomationSourceId } from '../../main/remote/automationOwnership';
import { AgentModelSelectionMode } from '../../shared/agent/constants';
import type { DshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import { defaultModelRef, isConfigured, type ModelConfig, resolveWebModel } from '../agent/config';
import { AgentRole } from '../agent/constants';
import type { WorkspaceAgent } from '../workspaces/constants';
import { WEB_MODEL_PROVIDER, webModelId } from './model';

type Agent = Pick<WorkspaceAgent, 'id' | 'enabled' | 'name' | 'model' | 'modelSelectionMode'>;

interface CommandOptions {
  agentId: string;
  imStore: Pick<IMStore, 'getCommandReceiptStore'>;
  coworkStore: DshImInboundCoworkStorePort;
  getConfig: () => ModelConfig;
  listAgents: () => Agent[];
  getPermissionPreset: (sessionId?: string) => DshPermissionPreset;
  setPermissionPreset: (preset: DshPermissionPreset, sessionId: string, assertAuthorized: () => void) => Promise<void>;
  setModelOverride: (sessionId: string, ref: string) => void;
  deleteMessage: (sessionId: string, messageId: string) => boolean;
  notifySessionsChanged?: (sessionId: string) => void;
}

const explicitModel = (agent?: Agent) => agent?.enabled && agent.modelSelectionMode === AgentModelSelectionMode.Explicit
  ? agent.model.trim() : '';

/** Keep the desktop router, authorization, queue and durable receipts. Only the model provider and session storage differ. */
export function createImCommands(options: CommandOptions): DshImInboundCommandDeps {
  const { coworkStore, listAgents, getConfig } = options;
  const agentFor = (id: string) => listAgents().find(agent => agent.id === id && agent.enabled);

  function requireSession(id: string, context: ImCommandExecutionContext) {
    assertImCommandSessionActor(coworkStore, id, context);
    const session = id && coworkStore.getSession(id);
    if (!session) throw new Error(t('imCommandNoSession'));
    if (session.agentId !== options.agentId || !agentFor(options.agentId)
      || !session.imPlatform || !context.sourceId.startsWith(imAutomationSourceId(session.imPlatform, ''))) {
      throw new Error(t('imCommandPermissionDenied'));
    }
    return session;
  }

  function catalog() {
    const config = getConfig();
    if (!isConfigured(config)) return [];
    if (config.providers) return buildImModelCatalogEntries({
      customProviders: Object.entries(config.providers).map(([providerKey, provider]) => ({
        providerKey, enabled: true, apiKey: 'configured', models: provider.models,
      })),
    });
    const ids = [config.model, ...(config.models ?? []), ...listAgents().map(explicitModel)];
    return buildImModelCatalogEntries({
      customProviders: [{
        providerKey: WEB_MODEL_PROVIDER, enabled: true, apiKey: 'configured',
        models: ids.filter(Boolean).map(id => ({ id: webModelId(id) })),
      }],
    });
  }

  function resolveEffectiveModel(session: CoworkSession | null, agentId: string): ImEffectiveModelInfo | null {
    const override = session?.modelOverride?.trim();
    const agentModel = explicitModel(agentFor(agentId));
    const config = getConfig();
    const { provider, model } = resolveWebModel(config, override || agentModel || defaultModelRef(config));
    if (!model) return null;
    const ref = provider + '/' + model;
    return {
      ref, label: ref,
      source: override ? ImModelSourceKind.Session : agentModel ? ImModelSourceKind.Agent : ImModelSourceKind.Default,
      ...(override && session?.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
    };
  }

  function patchModel(id: string, ref: string, context: ImCommandExecutionContext) {
    const session = requireSession(id, context);
    if (ref && !catalog().some(entry => entry.ref === ref)) {
      throw new Error(t('imCommandModelNotFound', { query: ref }));
    }
    let previous = resolveEffectiveModel(session, session.agentId)?.ref;
    const next = resolveEffectiveModel({ ...session, modelOverride: ref }, session.agentId)?.ref;
    options.setModelOverride(id, ref);
    // As in recordSessionModelChange, successive edits before the next turn
    // produce a single net change. Never add a notice to an empty session.
    if (previous && next && previous !== next && session.messages.some(message => message.type === AgentRole.User)) {
      for (let index = session.messages.length - 1; index >= 0; index--) {
        const message = session.messages[index];
        const change = message.metadata?.modelChange;
        if (message.type !== AgentRole.System || message.metadata?.kind !== CoworkSystemMessageKind.ModelChanged || !change) break;
        previous = change.previousModelRef;
        options.deleteMessage(id, message.id);
      }
      if (previous !== next) {
        coworkStore.addMessage?.(id, {
          type: AgentRole.System, content: '',
          metadata: {
            kind: CoworkSystemMessageKind.ModelChanged,
            modelChange: { previousModelRef: previous, nextModelRef: next, previousPresetId: null, nextPresetId: null },
          },
        });
      }
    }
    options.notifySessionsChanged?.(id);
  }

  return {
    receiptStore: options.imStore.getCommandReceiptStore(),
    getAgentName: id => agentFor(id)?.name,
    listAvailableModels: catalog,
    resolveEffectiveModel,
    applyModelSelection: async (id, entry, context) => {
      patchModel(id, entry.ref, context);
      return { displayLabel: entry.label };
    },
    resetModelToDefault: async (id, context) => patchModel(id, '', context),
    getPermissionPreset: options.getPermissionPreset,
    setPermissionPreset: async (preset, id, context) => {
      const check = () => { requireSession(id, context); };
      check();
      await options.setPermissionPreset(preset, id, check);
    },
  };
}
