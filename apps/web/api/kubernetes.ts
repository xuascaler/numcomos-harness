import { readFileSync } from 'node:fs';
import { request } from 'node:https';

import { Ops } from '../contract';
import { service } from './tenants';

const credentials = '/var/run/secrets/kubernetes.io/serviceaccount/';
export type Scale = (id: string, replicas: 0 | 1) => Promise<void>;
export type Change = { action: typeof Ops.quota; cpu: number; memory: number } |
  { action: typeof Ops.provider; endpoint: string; key: string; models?: string[]; providerId?: string } |
  { action: typeof Ops.resetProvider };
export type Settings = { vault?: Buffer; endpoints: string[]; patch: (id: string, change: Change, operationId: string) => Promise<void> };

export function modelEndpoints(value: string) {
  const endpoints = value.split(',').map(v => v.trim()).filter(Boolean);
  for (const endpoint of endpoints) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.origin + url.pathname !== endpoint ||
      !url.pathname.endsWith('/chat/completions')) throw new Error('Invalid ADMIN_MODEL_ENDPOINTS');
  }
  return [...new Set(endpoints)];
}

export function changeFor(action: string, data: Record<string, unknown>, endpoints: string[]): Change | undefined {
  const { cpu, memory, endpoint, key } = data;
  if (action === Ops.quota && typeof cpu === 'number' && Number.isInteger(cpu) && cpu >= 500 && cpu <= 16000 &&
    typeof memory === 'number' && Number.isInteger(memory) && memory >= 768 && memory <= 65536) {
    return { action, cpu, memory };
  }
  if (action === Ops.provider && typeof endpoint === 'string' && endpoints.includes(endpoint) &&
    typeof key === 'string' && /^[!-~]{1,4096}$/.test(key)) return { action, endpoint, key };
  if (action === Ops.resetProvider && endpoints.length) return { action };
}

export class PatchRejected extends Error {}

const merge = 'application/merge-patch+json';
function patch(path: string, data: object, contentType = merge) {
  const namespace = readFileSync(credentials + 'namespace', 'utf8').trim();
  const token = readFileSync(credentials + 'token', 'utf8').trim();
  return new Promise<void>((resolve, reject) => {
    const req = request({
      hostname: 'kubernetes.default.svc', ca: readFileSync(credentials + 'ca.crt'),
      path: path.replace('{namespace}', namespace),
      method: 'PATCH', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + token, 'content-type': contentType },
    }, res => {
      // Never log response bodies. A Secret patch response contains credential material.
      res.resume();
      if (res.statusCode === 200) resolve();
      else if (res.statusCode && [400, 401, 403, 404, 409, 415, 422].includes(res.statusCode)) reject(new PatchRejected());
      else reject(new Error('Kubernetes update failed: ' + res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify(data));
  });
}

const deployments = '/apis/apps/v1/namespaces/{namespace}/deployments/';
export const scaleDeployment: Scale = (id, replicas) =>
  patch(deployments + service(id) + '/scale', { spec: { replicas } });

export function settingsPatch(id: string, change: Change, operationId: string) {
  if (change.action === Ops.quota) {
    const root = '/spec/template/spec/containers/0';
    return { path: deployments + service(id), contentType: 'application/json-patch+json', data: [
      { op: 'test', path: '/spec/replicas', value: 0 },
      { op: 'test', path: root + '/name', value: 'api' },
      { op: 'add', path: '/spec/template/metadata/labels/lobster-change', value: operationId },
      { op: 'replace', path: root + '/resources/limits/cpu', value: change.cpu + 'm' },
      { op: 'replace', path: root + '/resources/limits/memory', value: change.memory + 'Mi' },
    ] };
  }
  const provider = change.action === Ops.provider ? change : null;
  return { path: '/api/v1/namespaces/{namespace}/secrets/' + service(id) + '-model', contentType: merge,
    data: { metadata: { labels: { 'lobster-change': operationId } }, data: {
      MODEL_PROVIDER_ID: provider?.providerId ? Buffer.from(provider.providerId).toString('base64') : null,
      MODEL: provider?.models ? Buffer.from(provider.models[0]).toString('base64') : null,
      MODEL_ALLOWLIST: provider?.models ? Buffer.from(provider.models.slice(1).join(',')).toString('base64') : null,
      MODEL_ENDPOINT: provider ? Buffer.from(provider.endpoint).toString('base64') : null,
      MODEL_API_KEY: provider ? Buffer.from(provider.key).toString('base64') : null,
    } } };
}
export const patchSettings: Settings['patch'] = (id, change, operationId) => {
  const spec = settingsPatch(id, change, operationId);
  return patch(spec.path, spec.data, spec.contentType);
};
