import { type McpOAuthActionResult, McpOAuthErrorCode, type McpOAuthStatusResult } from '../../shared/mcp/auth';
import { McpToolStatus } from '../../shared/mcp/constants';
import {
  McpToolDiscoveryErrorCode, type McpToolDiscoveryRequest, type McpToolDiscoveryResult,
} from '../../shared/mcp/toolDiscovery';
import { launchSummary, McpError, McpRoute, WebMcpTransport } from '../../web/mcp/constants';
import type { McpServerConfig, McpServerFormData } from '../types/mcp';
import { apiJson, getAgentId, postJson } from './api';
import { t } from './files';

type Catalog = { servers: (McpServerConfig & { ready: boolean })[] };
const changed = new Set<() => void>();
let watch: ReturnType<typeof setInterval> | undefined;
function notify() {
  for (const callback of changed) callback();
}
export { notify as notifyMcpChanged };

function message(error: unknown) {
  if (error instanceof Error) {
    if (error.message === McpError.Locked) return t('webMcpLocked');
    if (error.message === McpError.Invalid) return t('webMcpInvalid');
    if (error.message === McpError.Credentials) return t('webMcpCredentials');
    if (error.message === McpError.Unsupported) return t('mcpToolsUnavailable');
    if (error.message === McpError.Confirmation) return t('webMcpCancelled');
  }
  return t('mcpToolsLoadFailed');
}

function confirmation(data: McpToolDiscoveryRequest) {
  if (data.transportType !== WebMcpTransport.Stdio) return undefined;
  const summary = launchSummary(data);
  if (!window.confirm(t('webMcpConfirm') + '\n\n' + summary)) throw new Error(McpError.Confirmation);
  return summary;
}

interface Change {
  data?: McpServerFormData;
  id?: string;
  enabled?: boolean;
}

async function catalog(route: string = McpRoute.List, body?: Change) {
  const id = getAgentId();
  try {
    let config: McpToolDiscoveryRequest | undefined = body?.data;
    if (body?.enabled) {
      const { servers } = await apiJson<Catalog>(McpRoute.List, undefined, id);
      config = servers.find(server => server.id === body.id);
      if (!config || id !== getAgentId()) throw new Error(McpError.Changed);
    }
    const data = await apiJson<Catalog>(route, body && postJson({ ...body, confirmation: config && confirmation(config) }), id);
    if (id !== getAgentId()) return { success: false };
    if (body) notify();
    return { success: true, servers: data.servers };
  } catch (error) {
    return { success: false, error: message(error) };
  }
}

const unavailable = async () => ({ success: false, error: t('mcpToolsUnavailable') });
async function getToolStatus(id: string) {
  const result = await catalog();
  return result.servers?.find(server => server.id === id)?.ready ? McpToolStatus.Ready : McpToolStatus.Unavailable;
}

const signInError = (error: string): McpOAuthActionResult => ({ success: false, code: McpOAuthErrorCode.Failed, error });

async function signIn(id: string): Promise<McpOAuthActionResult> {
  const agent = getAgentId();
  const popup = window.open('about:blank', '_blank');
  if (!popup) return signInError(t('webMcpAuthPopup'));
  popup.opener = null;
  let watchClose: ReturnType<typeof setInterval> | undefined;
  try {
    const { url } = await apiJson<{ url: string }>(McpRoute.OAuthBegin, postJson({ id }), agent);
    if (popup.closed || getAgentId() !== agent) throw new Error(McpError.Changed);
    popup.location.replace(url);
    watchClose = setInterval(() => {
      if (popup.closed || getAgentId() !== agent) {
        clearInterval(watchClose);
        void apiJson(McpRoute.OAuthCancel, postJson({ id }), agent).catch(() => {});
      }
    }, 500);
    return await apiJson<McpOAuthActionResult>(McpRoute.OAuthFinish, postJson({ id }), agent);
  } catch {
    await apiJson(McpRoute.OAuthCancel, postJson({ id }), agent).catch(() => {});
    return signInError(t('mcpOAuthSignInFailed'));
  } finally {
    if (watchClose) clearInterval(watchClose);
    popup.close();
    notify();
  }
}

export const mcp = {
  list: () => catalog(),
  create: (data: McpServerFormData) => catalog(McpRoute.Create, { data }),
  update: (id: string, data: McpServerFormData) => catalog(McpRoute.Update, { id, data }),
  delete: (id: string) => catalog(McpRoute.Delete, { id }),
  setEnabled: (options: { id: string; enabled: boolean }) => catalog(McpRoute.Enabled, options),
  getToolStatus,
  toolsReady: async (id: string) => await getToolStatus(id) === McpToolStatus.Ready,
  async listTools(data: McpToolDiscoveryRequest): Promise<McpToolDiscoveryResult> {
    const id = getAgentId();
    try {
      const result = await apiJson<McpToolDiscoveryResult>(McpRoute.Discover, postJson({ data, confirmation: confirmation(data) }), id);
      if (getAgentId() !== id) throw new Error(McpError.Changed);
      return result;
    } catch (error) {
      return { success: false, error: message(error), code: McpToolDiscoveryErrorCode.Failed };
    }
  },
  onChanged(callback: () => void) {
    changed.add(callback);
    let id = getAgentId();
    watch ??= setInterval(() => {
      if (id === getAgentId()) return;
      id = getAgentId();
      notify();
    }, 1000);
    return () => {
      changed.delete(callback);
      if (!changed.size) {
        clearInterval(watch);
        watch = undefined;
      }
    };
  },
  fetchMarketplace: () => apiJson(McpRoute.Marketplace),
  connectQichacha: unavailable,
  setEnabledByRegistryId: unavailable,
  deleteByRegistryId: unavailable,
  retryLaunchResolution: unavailable,
  oauthStatus: () => apiJson<McpOAuthStatusResult>(McpRoute.OAuthStatus),
  oauthLogin: signIn,
  async oauthLogout(id: string): Promise<McpOAuthActionResult> {
    const result = await apiJson<McpOAuthActionResult>(McpRoute.OAuthLogout, postJson({ id }));
    notify();
    return result;
  },
  async oauthCancel(id: string) {
    const result = await apiJson<McpOAuthActionResult>(McpRoute.OAuthCancel, postJson({ id }));
    return result.success;
  },
  cliAccountConnected: async () => false,
  getWecomRecovery: async () => ({ expired: false, tasks: [] }),
  onWecomRecoveryChanged: () => () => {},
};
