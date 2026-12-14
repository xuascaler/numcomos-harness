import {
  type ImageEditingBridge, ImageEditingIpc, type ImageEditingResult, type ImageEditRequest, type ImageEditSnapshotImages, type ImageVersion,
} from '../../shared/imageEditing/types';
import { WEB_IMAGE_EDIT_ROUTE, WebImageAction } from '../../shared/localWeb/imageEditing';
import { apiJson, postJson } from './api';
import { t } from './files';
import { getWebModel } from './modelStore';

const listeners = new Set<(version: ImageVersion) => void>();
const changed = (version: ImageVersion) => listeners.forEach(callback => callback(version));

async function invoke<T>(action: string, input: unknown): Promise<ImageEditingResult<T>> {
  try {
    const result = await apiJson<ImageEditingResult<T>>(WEB_IMAGE_EDIT_ROUTE, postJson({ action, input }));
    if (result.success) return result;
  } catch { /* A failed edit must not reveal private paths or provider errors. */ }
  return { success: false, error: t('imageEditFailed') };
}

export const imageEditing: ImageEditingBridge & { submitLocal(request: ImageEditRequest): Promise<void> } = {
  open: input => invoke(ImageEditingIpc.Open, input),
  read: input => invoke(ImageEditingIpc.Read, input),
  list: input => invoke(ImageEditingIpc.List, input),
  stage: input => invoke(ImageEditingIpc.Stage, input),
  history: input => invoke(ImageEditingIpc.History, input),
  async readSnapshot(input) {
    const result = await invoke<ImageEditSnapshotImages>(ImageEditingIpc.ReadSnapshot, input);
    if (result.success) {
      for (const item of Object.values(result.data)) {
        if (typeof item.bytes === 'string') item.bytes = Uint8Array.from(atob(item.bytes), char => char.charCodeAt(0));
      }
    }
    return result;
  },
  async save(input) {
    const result = await invoke<ImageVersion>(ImageEditingIpc.Save, input);
    if (result.success) changed(result.data);
    return result;
  },
  async submitLocal(request) {
    const endpoint = getWebModel()?.media?.image;
    if (!endpoint) throw new Error(t('webImageSetup'));
    const prompt = t('webImageConfirm').replace('{model}', endpoint.model).replace('{address}', endpoint.baseUrl);
    if (!window.confirm(prompt)) throw new Error(t('cancel'));
    const result = await invoke<ImageVersion>(WebImageAction.Submit, { sessionId: request.source.sessionId, requestId: request.id });
    if (!result.success) throw new Error(result.error);
    changed(result.data);
  },
  onChanged(callback) {
    listeners.add(callback);
    return () => { listeners.delete(callback); };
  },
};
