import { DshView } from '@shared/localWeb/constants';

import { AgentError } from '../../web/agent/constants';
import { apiJson, getAgentId, postJson } from './api';

// Only the initiating click may start the host automatically. A direct link
// to the transition page still requires a local user gesture.
const launchAgentKey = 'lobster-web:dsh-launch-agent';

export async function openEcosystemView() {
  let tab: Window | null = null;
  try {
    // Create the tab within the click, before any asynchronous host setup.
    tab = window.open('about:blank', '_blank');
    if (!tab) return { ok: false };
    tab.opener = null;
    tab.sessionStorage.setItem(launchAgentKey, getAgentId());
    tab.location.replace(DshView.Page);
    return { ok: true };
  } catch {
    tab?.close();
    return { ok: false };
  }
}

export function takeLaunchAgent(storage: Pick<Storage, 'getItem' | 'removeItem'>) {
  const id = storage.getItem(launchAgentKey);
  storage.removeItem(launchAgentKey);
  return id || undefined;
}

export async function requestDshView(agentId: string) {
  const { path } = await apiJson<{ path?: string }>(DshView.Route, {
    ...postJson({}), signal: AbortSignal.timeout(90_000),
  }, agentId);
  // Only ever navigate to a one-use local redirect. An authenticated runtime
  // URL must never be stored in LobsterAI state, links or browser storage.
  if (typeof path !== 'string' || !path.startsWith(DshView.TicketPrefix)
    || !/^[a-f0-9-]{36}$/i.test(path.slice(DshView.TicketPrefix.length))) {
    throw new Error(AgentError.DshUnavailable);
  }
  return path;
}
