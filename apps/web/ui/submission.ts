// A receipt is tab-local. No draft, token, tool parameter or response text is persisted.
const storageKey = 'lobster.submission';
export function remember(scope: string, key: string) {
  try { sessionStorage.setItem(storageKey, JSON.stringify({ scope, key })); }
  catch { /* Storage can be disabled by browser policy. Live reconnect still works. */ }
}
export function forget() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage disabled. */ }
}
export function discardOtherAccount(owner: string) {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (data && !data.scope?.startsWith(owner + '/')) forget();
  } catch { forget(); }
}
export function receipt(scope: string): string | undefined {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (data?.scope === scope && typeof data.key === 'string' && /^[a-f0-9]{32}$/.test(data.key)) return data.key;
  } catch { /* Drop invalid or stale receipts. */ }
  forget();
}
