import { useEffect, useState } from 'react';

import { LocalPage } from '../../shared/localWeb/constants';
import { WebMedia, type WebMediaEndpoint, type WebModelCatalog, WebModelStorage } from '../../shared/localWeb/models';
import { ProviderName } from '../../shared/providers';
import { AgentRoute } from '../../web/agent/constants';
import Modal from '../components/common/Modal';
import ModelSettingsSection, { type ModelSettingsSectionProps } from '../components/settings/ModelSettingsSection';
import { getProviderDisplayName } from '../config';
import { i18nService } from '../services/i18n';
import { apiJson, postJson } from './api';
import { enterprise } from './enterpriseHost';
import { managedOwner } from './managed';
import { getWebModel, refreshWebModel, WEB_MODEL_UPDATED } from './modelStore';

export { DeleteProviderConfirmDialog } from '../components/settings/ModelSettingsSection';

const field = 'mt-1 h-10 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-primary';
const button = 'rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50';
const t = (key: string) => i18nService.t(key);
type MediaDraft = Partial<Record<WebMedia, WebMediaEndpoint & { apiKey?: string }>>;

function UnlockSettings() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return <form className="mx-auto mt-8 max-w-md space-y-4" onSubmit={async event => {
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const unlockPassword = new FormData(event.currentTarget).get('unlockPassword');
      await apiJson(AgentRoute.Config, postJson({ unlockPassword }));
      location.replace(LocalPage.ModelSetup);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }}>
    <label>{t('webUnlockPassword')}<input type="password" name="unlockPassword" autoComplete="off" required className={field} /></label>
    <p className="text-xs leading-5 text-secondary">{t('webUnlockHint')}</p>
    {failed && <p role="alert" className="text-sm text-red-600">{t('webUnlockFailed')}</p>}
    <button type="submit" disabled={busy} className={button}>{t('webUnlock')}</button>
  </form>;
}

function StorageDialog({ settings, close }: { settings: WebModelCatalog; close: () => void }) {
  const [media, setMedia] = useState<MediaDraft>(settings.media ?? {});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const saved = settings.storage === WebModelStorage.Unlocked;
  const entries = Object.entries(settings.providers ?? {}).filter(([, item]) => item.enabled !== false);
  const dismiss = () => { if (!busy) close(); };
  return <Modal onClose={dismiss} onEscape={dismiss} overlayClassName="fixed inset-0 z-[70] modal-backdrop flex items-center justify-center p-4"
    className="max-h-[85vh] w-[520px] max-w-full overflow-y-auto rounded-2xl border border-border bg-background p-6 text-foreground shadow-xl">
    <form className="space-y-4 text-sm" onSubmit={async event => {
      event.preventDefault();
      event.stopPropagation();
      if (busy) return;
      setBusy(true);
      setFailed(false);
      try {
        const storagePassword = new FormData(event.currentTarget).get('storagePassword');
        await apiJson(AgentRoute.Config, postJson({
          media: Object.fromEntries(Object.entries(media).filter(([, item]) => item.model.trim())),
          ...(storagePassword ? { storagePassword } : {}),
        }));
        await refreshWebModel();
        close();
      } catch {
        setFailed(true);
        setBusy(false);
      }
    }}>
      <h2 className="text-lg font-semibold">{t('webStorageMedia')}</h2>
      {!saved && <label className="block">{t('webStoragePassword')}<input type="password" name="storagePassword"
        autoComplete="new-password" minLength={8} maxLength={1024} className={field} /></label>}
      <p className="text-xs leading-5 text-secondary">{t(saved ? 'webStorageOpen' : 'webStorageHint')}</p>
      <details className="rounded-lg border border-border p-3" open={Object.keys(settings.media ?? {}).length > 0 || undefined}>
        <summary className="cursor-pointer text-sm font-medium">{t('webMediaServices')}</summary>
        <p className="mt-2 text-xs leading-5 text-secondary">{t('webMediaHint')}</p>
        {Object.values(WebMedia).map(kind => {
          const item = media[kind] ?? { model: '', baseUrl: '', provider: settings.defaultProvider };
          const patch = (change: Partial<typeof item>) => setMedia({ ...media, [kind]: { ...item, ...change } });
          return <div key={kind} className="mt-3 flex flex-col gap-1">
            <label>{t(kind === WebMedia.Image ? 'webImageService' : 'webVoiceService')}
              <input className={field} name={kind + 'Model'} value={item.model} onChange={event => patch({ model: event.target.value })} />
            </label>
            {item.model.trim() && <>
              <select className={field} aria-label={t('webModelProvider')} value={item.provider ?? ''}
                onChange={event => patch({ provider: event.target.value || undefined, apiKey: '', baseUrl: '', hasKey: false })}>
                {entries.map(([key, entry]) => <option key={key} value={key}>{entry.displayName || getProviderDisplayName(key)} · {key}</option>)}
                <option value="">{t('webMediaExternal')}</option>
              </select>
              {!item.provider && <>
                <label>{t('webAddress')}<input className={field} type="url" value={item.baseUrl} required
                  onChange={event => patch({ baseUrl: event.target.value })} /></label>
                <label>{t('webKey')}<input className={field} type="password" autoComplete="off" value={item.apiKey ?? ''}
                  placeholder={t(item.hasKey ? 'webRetainedKey' : 'webOptional')} onChange={event => patch({ apiKey: event.target.value })} /></label>
              </>}
            </>}
          </div>;
        })}
      </details>
      {failed && <p role="alert" className="text-red-600">{t('webStorageSaveFailed')}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={dismiss} disabled={busy} className="rounded-lg border border-border px-4 py-2">{t('cancel')}</button>
        <button type="submit" disabled={busy} className={button}>{t('save')}</button>
      </div>
    </form>
  </Modal>;
}

// Only the browser build wraps the desktop provider editor with vault and media controls.
export default function ModelSettings(props: ModelSettingsSectionProps) {
  const [settings, setSettings] = useState(getWebModel);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const refresh = () => setSettings(getWebModel());
    window.addEventListener(WEB_MODEL_UPDATED, refresh);
    return () => window.removeEventListener(WEB_MODEL_UPDATED, refresh);
  }, []);
  if (enterprise || managedOwner) return <section className="space-y-2 p-4">
    <h3 className="font-medium">{enterprise?.model || settings?.model}</h3>
    <p className="text-sm text-secondary">{t('webServerModels')}</p>
  </section>;
  if (settings?.storage === WebModelStorage.Locked) return <UnlockSettings />;
  const visible = { ...props.visibleProviders };
  Reflect.deleteProperty(visible, ProviderName.Copilot);
  return <>
    <ModelSettingsSection {...props} visibleProviders={visible} localControls={
      <div className="flex items-center justify-between gap-2 px-1 text-xs">
        <span className="text-secondary">{t(settings?.storage === WebModelStorage.Unlocked ? 'webStorageEncrypted' : 'webStorageTemporary')}</span>
        <button type="button" onClick={() => setOpen(true)} className="text-primary hover:underline">{t('webStorageMedia')}</button>
      </div>
    } />
    {open && settings && <StorageDialog settings={settings} close={() => setOpen(false)} />}
  </>;
}
