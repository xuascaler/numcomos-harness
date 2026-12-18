import { DshView } from '@shared/localWeb/constants';

import type { EnterpriseHost, StartRenderer } from '../../../apps/web/renderer';
import { listAgents } from './agents';
import { bindAgent } from './api';
import { installBrowserBridge } from './browserBridge';
import { bindEnterprise } from './enterpriseHost';
import { watchManagedSession } from './managed';
import { notifyMcpChanged } from './mcp';
import { notifySkillsChanged } from './skills';

async function startWebApp(host?: EnterpriseHost) {
  if (host) bindEnterprise(host);
  if (!host && location.pathname + location.search === DshView.Page) {
    const { mountDshView } = await import('./DshViewPage');
    return mountDshView();
  }
  await installBrowserBridge();
  await listAgents();
  const { store } = await import('../store');
  bindAgent(() => store.getState().agent.currentAgentId, () => store.getState().cowork.currentSession);
  await import('../main');
}
async function boot() {
  watchManagedSession();
  if (import.meta.env.MODE !== 'enterprise') return startWebApp();
  await import('./enterprise.css');
  const path = '/app.js';
  const { mount }: { mount: (start: StartRenderer) => void } = await import(/* @vite-ignore */ path);
  mount(async host => {
    await startWebApp(host);
    const { coworkService } = await import('../services/cowork');
    const { CoworkUiEvent } = await import('../components/cowork/constants');
    const { restore } = await import('./enterpriseChat');
    const view = async (id: string) => {
      await coworkService.loadSessions();
      await coworkService.loadSession(id);
    };
    const { restoredStream } = await import('./coworkBridge');
    const { store } = await import('../store');
    const { receipt } = await import('../../../apps/web/ui/submission');
    const selection = 'lobster-session:' + host.scope;
    let recovering = false;
    async function reconnect() {
      if (recovering || !receipt(host.scope)) return;
      recovering = true;
      try { await restore(host, view, restoredStream()); } finally { recovering = false; }
    }
    window.addEventListener('online', reconnect);
    window.addEventListener('pagehide', () => {
      const id = store.getState().cowork.currentSession?.id;
      if (id && /^[a-f0-9-]{36}$/.test(id)) sessionStorage.setItem(selection, id);
      else sessionStorage.removeItem(selection);
    });
    const last = sessionStorage.getItem(selection);
    sessionStorage.removeItem(selection);
    if (receipt(host.scope)) void reconnect();
    else if (last && /^[a-f0-9-]{36}$/.test(last)) void view(last).catch(() => {});
    return {
      view,
      extensionsChanged() { notifySkillsChanged(); notifyMcpChanged(); },
      insert(text) {
        window.dispatchEvent(new CustomEvent(CoworkUiEvent.FocusInput, { detail: { append: text } }));
      },
    };
  });
}
void boot().catch(error => {
  console.error('[LocalWeb] Startup failed', error);
  const retry = document.createElement('button');
  retry.textContent = '↻ LobsterAI';
  retry.onclick = () => location.reload();
  document.getElementById('root')?.replaceChildren(retry);
});
