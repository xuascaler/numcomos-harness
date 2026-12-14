import { DshView } from '@shared/localWeb/constants';

import { listAgents } from './agents';
import { bindAgent } from './api';
import { installBrowserBridge } from './browserBridge';

async function startWebApp() {
  if (location.pathname + location.search === DshView.Page) {
    const { mountDshView } = await import('./DshViewPage');
    return mountDshView();
  }
  await installBrowserBridge();
  await listAgents();
  const { store } = await import('../store');
  bindAgent(() => store.getState().agent.currentAgentId, () => store.getState().cowork.currentSession);
  await import('../main');
}
void startWebApp().catch(error => {
  console.error('[LocalWeb] Startup failed', error);
  const retry = document.createElement('button');
  retry.textContent = '↻ LobsterAI';
  retry.onclick = () => location.reload();
  document.getElementById('root')?.replaceChildren(retry);
});
