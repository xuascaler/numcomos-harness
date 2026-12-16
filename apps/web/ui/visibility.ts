import { useEffect, useState } from 'react';

import { Observe } from '../contract';

export const observeHeaders = { [Observe.request]: Observe.enabled };

// A new revision restarts the effect immediately when the tab becomes visible or regains focus.
export function useVisibleRevision() {
  const [revision, change] = useState(document.hidden ? 0 : 1);
  useEffect(() => {
    const refresh = () => change(n => document.hidden ? 0 : n + 1);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return revision;
}

export function sampleTime(response: Response) {
  const time = response.headers.get(Observe.sample);
  return time === null ? undefined : Number(time);
}
