import { type DecisionModelConfigUpdate, DecisionModelIpcChannel as Action } from '../../shared/decisionModel/constants';
import { WEB_DECISION_ROUTE } from '../../shared/localWeb/models';
import { apiJson, postJson } from './api';
import { t } from './files';

async function call<T>(action: Action, draft?: DecisionModelConfigUpdate): Promise<T> {
  try { return await apiJson<T>(WEB_DECISION_ROUTE, postJson({ action, draft })); }
  catch { throw new Error(t('failedToSaveSettings')); }
}

export const decisionModel: Window['electron']['decisionModel'] = {
  getConfig: () => call(Action.GetConfig),
  saveConfig: draft => call(Action.SaveConfig, draft),
  testConnection: draft => call(Action.TestConnection, draft),
  discoverModels: draft => call(Action.DiscoverModels, draft),
};
