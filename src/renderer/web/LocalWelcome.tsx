import { useState } from 'react';

import { WebModelStorage } from '../../shared/localWeb/models';
import { openWebModelSettings } from '../components/settings/webModelNavigation';
import { i18nService } from '../services/i18n';
import { enterprise } from './enterpriseHost';
import { managedOwner } from './managed';
import { getWebModel } from './modelStore';

export default function LocalWelcome({ onContinueAsGuest }: { onContinueAsGuest?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const t = (key: string) => i18nService.t(key);
  const model = getWebModel();
  const enter = async (settings: boolean) => {
    setBusy(true);
    try {
      await onContinueAsGuest?.();
      if (settings) openWebModelSettings();
    } finally { setBusy(false); }
  };
  return <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-sm">
    <section className="w-[540px] max-w-[94vw] rounded-2xl border border-border bg-background p-6 text-foreground shadow-xl">
      <h1 className="text-xl font-semibold">LobsterAI · {t(enterprise || managedOwner ? 'webServer' : 'webLocal')}</h1>
      <p className="mt-3 text-sm leading-6 text-secondary">{t(managedOwner ? 'webManagedNotice' : enterprise ? 'webServerNotice' : 'webLocalNotice')}</p>
      <div className="mt-5 flex justify-end gap-3">
        <button type="button" disabled={busy} className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-surface-raised"
          onClick={() => void enter(false)}>{t('webEnter')}</button>
        {!model?.configured && <button type="button" disabled={busy}
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          onClick={() => void enter(true)}>{t(model?.storage === WebModelStorage.Locked ? 'webUnlock' : 'webModel')}</button>}
      </div>
    </section>
  </div>;
}
