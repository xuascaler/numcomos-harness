import { ManagedWeb as M } from '@shared/localWeb/managed';

export const managedOwner = typeof document === 'undefined' ? undefined
  : document.querySelector<HTMLMetaElement>('meta[name="' + M.Meta + '"]')?.content;

export function socketUrl(path: string, page: Pick<Location, 'host' | 'protocol'> = location, owner = managedOwner) {
  const scheme = page.protocol === 'https:' ? 'wss://' : 'ws://';
  const url = new URL(path, scheme + page.host);
  if (owner) url.searchParams.set('account', owner);
  return url.href;
}

export function watchManagedSession() {
  if (!managedOwner) return;
  const refresh = async () => {
    if (document.hidden) return;
    const response = await fetch(M.Refresh, { method: 'POST', headers: { [M.Account]: managedOwner } }).catch(() => null);
    if (response && [401, 403].includes(response.status)) location.replace(M.Login);
  };
  window.setInterval(refresh, 30 * 60 * 1000);
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
}
