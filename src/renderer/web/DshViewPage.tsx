import '../index.css';

import { ArrowPathIcon } from '@heroicons/react/24/outline';
import { AgentId } from '@shared/agent';
import { createRoot } from 'react-dom/client';

import { i18nService } from '../services/i18n';
import { THEME_ID_STORAGE_KEY } from '../theme/engine/theme-manager';
import { requestDshView, takeLaunchAgent } from './dshView';
import { errorMessage, t } from './files';

export function mountDshView() {
  document.title = t('webDshView') + ' · LobsterAI';
  document.documentElement.lang = i18nService.getLanguage();
  const theme = localStorage.getItem(THEME_ID_STORAGE_KEY);
  if (theme) document.documentElement.dataset.theme = theme;
  const root = createRoot(document.getElementById('root')!);
  const agentId = takeLaunchAgent(sessionStorage);

  function render(opening: boolean, error?: string) {
    root.render(
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-center text-foreground">
        <img src="/logo.png" alt="" className="size-12 rounded-xl" />
        <h1 className="text-lg font-semibold">{t('webDshView')}</h1>
        {opening && <p role="status" className="flex items-center gap-2 text-sm text-secondary">
          <ArrowPathIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          {t('webDshOpening')}
        </p>}
        {error && <p role="alert" className="max-w-sm text-sm text-secondary">{error}</p>}
        {!opening && <button type="button" className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground"
          onClick={() => void open()}>
          {t(error ? 'retry' : 'dshPluginsEmbeddedOpenFullView')}
        </button>}
      </main>,
    );
  }

  async function open() {
    render(true);
    try {
      location.replace(await requestDshView(agentId ?? AgentId.Main));
    } catch (error) {
      render(false, errorMessage(error));
    }
  }

  if (agentId) void open();
  else render(false);
}
