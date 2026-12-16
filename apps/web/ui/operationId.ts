import { requestKey } from './RunMonitor';

// getRandomValues also works when the private deployment is accessed over HTTP.
export function operationId() {
  const key = requestKey();
  return [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20)].join('-');
}
