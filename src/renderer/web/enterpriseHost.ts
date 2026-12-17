import type { EnterpriseHost } from '../../../apps/web/renderer';

export let enterprise: EnterpriseHost | undefined;
export const compactServerView = () => !!enterprise && window.innerWidth <= 760;

export function bindEnterprise(host: EnterpriseHost) {
  enterprise = host;
}
