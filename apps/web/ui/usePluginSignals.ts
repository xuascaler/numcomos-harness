import { useCallback, useEffect, useRef } from 'react';

import { Route } from '../contract';
import { Signal, type Snapshot } from '../uiPlugins';

export function usePluginSignals(request: (url: string, init: RequestInit) => Promise<Response>,
  snapshot: Snapshot | undefined, active: boolean, refresh: () => void) {
  const sent = useRef(new Map<string, Promise<boolean>>());
  const checks = snapshot?.checks;
  useEffect(() => {
    sent.current.clear();
  }, [request]);
  const report = useCallback((id: string, event: Signal): Promise<boolean> => {
    const trial = checks?.find(check => check.id === id);
    if (!active || !trial) return Promise.resolve(false);
    const key = `${trial.batch}/${id}/${event}`;
    const previous = sent.current.get(key);
    if (previous) return previous;
    const pending = request(Route.pluginHealth, {
      method: 'POST', body: JSON.stringify({ ...trial, event }), signal: AbortSignal.timeout(8000),
    }).then(async response => {
      if ((await response.json()).rolledBack) refresh();
      return true;
    }).catch(error => {
      if (sent.current.get(key) === pending) sent.current.delete(key);
      if (error instanceof Response && error.status === 409) refresh();
      return false;
    });
    sent.current.set(key, pending);
    return pending;
  }, [active, checks, request, refresh]);

  useEffect(() => {
    for (const key of sent.current.keys()) {
      if (!checks?.some(c => key.startsWith(`${c.batch}/${c.id}/`))) sent.current.delete(key);
    }
    if (!active || !checks?.length) return;
    // Only count a committed workspace. Admin previews and background tabs never report impressions.
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function apply() {
      const results = await Promise.all(checks!.map(c => report(c.id, Signal.applied)));
      if (!stopped && results.includes(false)) timer = setTimeout(apply, 15000);
    }
    void apply();
    return () => { stopped = true; clearTimeout(timer); };
  }, [checks, active, report]);
  return report;
}
