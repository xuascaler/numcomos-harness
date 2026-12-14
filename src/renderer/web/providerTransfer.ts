import { WEB_MODEL_KEY, type WebModelCatalog } from '../../shared/localWeb/models';
import { ProviderName } from '../../shared/providers';
import { AgentRoute } from '../../web/agent/constants';
import type { ProvidersConfig } from '../components/settings/modelProviderUtils';
import { validateEncryptedProvidersFile, validateExportPassword } from '../services/providerTransferCrypto';
import { ProviderTransferError, ProviderTransferErrorCode } from '../services/providerTransferTypes';
import { apiFetch, postJson } from './api';

export function prepareWebProviderExport(providers: ProvidersConfig, model?: WebModelCatalog): ProvidersConfig {
  // A keyless loopback provider also uses the marker to enable the desktop
  // test button. It has no credential to export.
  return Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
    const stored = model?.providers?.[id] ?? (!model?.providers && id === ProviderName.OpenAI ? model : undefined);
    const keyless = provider.apiKey === WEB_MODEL_KEY && stored?.hasKey === false;
    return [id, keyless ? { ...provider, apiKey: '' } : provider];
  }));
}

export const webEncryptProviders = (unlockPassword: string) => async (plaintext: string, password: string) => {
  validateExportPassword(password);
  const response = await apiFetch(AgentRoute.ExportProviders, postJson({
    includeApiKeys: true, unlockPassword, password, providers: JSON.parse(plaintext),
  }));
  if (response.status === 403) throw new ProviderTransferError(ProviderTransferErrorCode.UnlockFailed);
  if (response.status === 413) throw new ProviderTransferError(ProviderTransferErrorCode.TooLarge);
  const body = await response.json();
  if (!response.ok) throw new ProviderTransferError(Object.values(ProviderTransferErrorCode).includes(body.error)
    ? body.error : ProviderTransferErrorCode.InvalidFile);
  return validateEncryptedProvidersFile(body);
};
