import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Route } from '../contract';
import { activeManifest, compose, pluginLimit, revisionKey, type Snapshot, validManifest, validPolicy } from '../uiPlugins';
import { usePluginSignals } from './usePluginSignals';

type Request = (url: string, init?: RequestInit) => Promise<Response>;

async function read(response: Response) {
  const data: Snapshot = await response.json();
  if (!Number.isSafeInteger(data?.revision) || data.revision < 0 || typeof data.canManage !== 'boolean'
    || !Array.isArray(data.items) || data.items.length > pluginLimit
    || !data.items.every(item => typeof item?.enabled === 'boolean' && validManifest(item.manifest)
      && (item.previous === undefined || validManifest(item.previous))
      && (item.unpublished === undefined || typeof item.unpublished === 'boolean')
      && (item.rollout === undefined || (validManifest(item.rollout?.manifest)
        && item.rollout.manifest.id === item.manifest.id && typeof item.rollout.included === 'boolean'
        && (item.rollout.policy === undefined || validPolicy(item.rollout.policy))
        && Array.isArray(item.rollout.accounts) && Number.isInteger(item.rollout.percent))))) throw new Error();
  if (data.checks !== undefined && (!Array.isArray(data.checks) || data.checks.length > pluginLimit
    || !data.checks.every(c => Number.isSafeInteger(c?.batch) && data.items.some(p =>
      p.manifest.id === c.id && activeManifest(p)?.version === c.version)))) throw new Error();
  return data;
}

export function useUiPlugins(request: Request, connected: boolean, visible: number, workspace: boolean) {
  const [snapshot, show] = useState<Snapshot>();
  const [offline, warn] = useState(false);
  const latest = useRef<Snapshot>(undefined);
  const [retry, reload] = useState(0);
  const channel = useRef<BroadcastChannel | null>(null);
  const refresh = useCallback(() => reload(n => n + 1), []);
  const apply = useCallback((data: Snapshot) => {
    if (latest.current && data.revision < latest.current.revision) return;
    latest.current = data;
    show(data);
    warn(false);
  }, []);

  useEffect(() => {
    latest.current = undefined;
    show(undefined);
    warn(false);
    if (!connected || !window.BroadcastChannel) return;
    let updates: BroadcastChannel;
    try { updates = new BroadcastChannel(Route.uiPlugins); }
    catch { return; } // Storage restrictions can disable cross-tab messaging.
    channel.current = updates;
    // An untrusted tab can only trigger an authenticated re-read, never supply a plugin.
    updates.onmessage = refresh;
    return () => { updates.close(); channel.current = null; };
  }, [connected, request, refresh]);

  useEffect(() => {
    if (!connected || !visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let delay = 3000;
    async function sync() {
      const current = latest.current;
      const query = current ? '?since=' + revisionKey(current) : '';
      try {
        const response = await request(Route.uiPlugins + query, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        const next = response.status === 204 ? undefined : await read(response);
        if (controller.signal.aborted) return;
        if (next) apply(next);
        warn(false);
        delay = 3000;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof Response && [401, 403].includes(error.status)) {
          latest.current = undefined;
          show(undefined);
        }
        warn(true);
        delay = Math.min(30000, delay * 2);
      }
      timer = setTimeout(sync, delay);
    }
    void sync();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connected, request, visible, retry, apply]);

  async function update(command: object) {
    const response = await request(Route.uiPlugins, {
      method: 'POST', body: JSON.stringify({ ...command, revision: snapshot?.revision }),
      signal: AbortSignal.timeout(15000),
    });
    apply(await read(response));
    channel.current?.postMessage(null);
  }
  const layout = useMemo(() => compose(snapshot?.items ?? []), [snapshot]);
  const report = usePluginSignals(request, snapshot, workspace && !!visible, refresh);
  return { snapshot, report, offline, refresh, update, layout, request };
}
export type PluginState = ReturnType<typeof useUiPlugins>;
