import { encryptProviderTransfer, validateExportPassword } from '../../renderer/services/providerTransferCrypto';
import {
  isTransferRecord, parseTransferJson, ProviderTransferError, ProviderTransferErrorCode as Code,
  ProviderTransferLimits, requireTransfer,
} from '../../renderer/services/providerTransferTypes';
import { WEB_MODEL_KEY } from '../../shared/localWeb/models';
import { ApiFormat } from '../../shared/providers';
import { type ModelConfig, resolveWebApiKey, verifyWebStoragePassword } from './config';

// The renderer prepares the original v3 allowlisted fields. Resolve masked
// references only after re-authentication. Never return the resolved JSON.
export async function exportWebProviders(request: Request, config: ModelConfig): Promise<Response> {
  try {
    const data = parseTransferJson(await request.text());
    requireTransfer(isTransferRecord(data) && data.includeApiKeys === true
      && typeof data.password === 'string' && typeof data.unlockPassword === 'string'
      && isTransferRecord(data.providers));
    validateExportPassword(data.password);
    if (!verifyWebStoragePassword(config, data.unlockPassword)) {
      return Response.json({ error: Code.UnlockFailed }, { status: 403 });
    }
    const entries = Object.entries(data.providers);
    requireTransfer(entries.length > 0 && entries.length <= ProviderTransferLimits.Providers);
    for (const [provider, draft] of entries) {
      requireTransfer(isTransferRecord(draft) && typeof draft.apiKey === 'string');
      if (draft.apiKey !== WEB_MODEL_KEY) {
        requireTransfer(!draft.apiKey.includes(WEB_MODEL_KEY[0]));
        continue;
      }
      requireTransfer(typeof draft.baseUrl === 'string' && typeof draft.apiFormat === 'string'
        && Object.values<string>(ApiFormat).includes(draft.apiFormat)
        && (draft.codingPlanEnabled === undefined || typeof draft.codingPlanEnabled === 'boolean'));
      const key = resolveWebApiKey(config, provider, {
        baseUrl: draft.baseUrl, apiFormat: draft.apiFormat, codingPlanEnabled: draft.codingPlanEnabled === true,
      });
      if (!key) throw new ProviderTransferError(Code.EndpointConflict);
      draft.apiKey = key;
    }
    const file = await encryptProviderTransfer(JSON.stringify(data.providers), data.password);
    const json = JSON.stringify(file, null, 2);
    if (Buffer.byteLength(json) > ProviderTransferLimits.FileBytes) throw new ProviderTransferError(Code.TooLarge);
    return new Response(json, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  } catch (error) {
    return Response.json({ error: error instanceof ProviderTransferError ? error.code : Code.InvalidFile }, { status: 400 });
  }
}
