import { readFileSync } from 'node:fs';
import { request } from 'node:https';

import { service } from './tenants';

const credentials = '/var/run/secrets/kubernetes.io/serviceaccount/';
export type Scale = (id: string, replicas: 0 | 1) => Promise<void>;

// Only touch pre-provisioned Deployments through their scale subresource.
export const scaleDeployment: Scale = async (id, replicas) => {
  const namespace = readFileSync(credentials + 'namespace', 'utf8').trim();
  const token = readFileSync(credentials + 'token', 'utf8').trim();
  await new Promise<void>((resolve, reject) => {
    const req = request({
      hostname: 'kubernetes.default.svc', ca: readFileSync(credentials + 'ca.crt'),
      path: '/apis/apps/v1/namespaces/' + namespace + '/deployments/' + service(id) + '/scale',
      method: 'PATCH', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/merge-patch+json' },
    }, res => {
      res.resume();
      if (res.statusCode === 200) resolve();
      else reject(new Error('Scale failed: ' + res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ spec: { replicas } }));
  });
};
