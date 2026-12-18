// Public and internal paths for the optional per-account Local Web service.
export const ManagedWeb = {
  Login: '/auth/login', Logout: '/auth/logout', Register: '/auth/register',
  Session: '/auth/session', Refresh: '/auth/refresh',
  Center: '/manage', Script: '/manage/center.js', Style: '/manage/center.css',
  Policy: '/internal/runtime/policy', Restart: '/internal/restart',
  Dsh: '/dsh/view/', Owner: 'x-runtime-owner', Generation: 'x-runtime-generation',
  Binding: 'x-runtime-session', Account: 'x-lobster-account', Meta: 'lobster-managed-account',
  Runtime: '/internal/runtime', Live: '/livez', Ready: '/readyz',
  Port: 5180,
  Budget: 'MODEL_BUDGET_EXCEEDED',
  ImportLock: '.lobster-importing', OwnerFile: '.lobster-owner', Manifest: '.lobster-migration.json',
} as const;

export function publicOrigin(value: string) {
  const url = new URL(value);
  if (url.origin !== value || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
    throw new Error('Set PUBLIC_ORIGIN to the external HTTPS origin without a trailing slash');
  }
  return url;
}
