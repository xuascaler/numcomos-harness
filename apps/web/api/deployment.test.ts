import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { expect, test } from 'vitest';
import { parseAllDocuments } from 'yaml';

test('enterprise rollouts protect replicated services without scaling single-writer workers', () => {
  const dir = mkdtempSync(resolve('.test-cluster-'));
  try {
    for (const name of ['deploy', 'api']) mkdirSync(join(dir, name));
    for (const path of ['deploy/platform.ts', 'deploy/k8s.yaml', 'api/tenants.ts']) copyFileSync(path, join(dir, path));
    const generate = (args: string[], overrides: Record<string, string> = {}) =>
      execFileSync(process.execPath, ['deploy/platform.ts', ...args], {
        cwd: dir, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, IMAGE_PREFIX: 'registry.invalid/team',
          IMAGE_TAG: 'test', WEB_MAX_REPLICAS: undefined, CONTROL_MAX_REPLICAS: undefined, SCHEDULER_MAX_REPLICAS: undefined,
          WEB_REPLICAS: undefined, CONTROL_REPLICAS: undefined, SCHEDULER_REPLICAS: undefined, ...overrides },
      });
    generate(['init', 'alpha', 'beta']);
    const render = (env: Record<string, string>) => {
      const text = generate(['cluster'], env);
      expect(text).not.toContain(readFileSync(join(dir, 'private/alpha.login'), 'utf8').trim());
      expect(text).not.toMatch(/workerToken|loginHash|postgres:\/\//);
      return parseAllDocuments(text).map(doc => doc.toJS());
    };
    const defaults = render({});
    expect(defaults.some(item => item.kind === 'PodDisruptionBudget')).toBe(false);
    expect(defaults.filter(item => item.kind === 'Deployment').every(item => item.spec.replicas === 1)).toBe(true);
    const docs = render({ WEB_REPLICAS: '2', CONTROL_REPLICAS: '3', SCHEDULER_REPLICAS: '2' });
    const find = (kind: string, name: string) => docs.find(item => item.kind === kind && item.metadata.name === name).spec;
    for (const [name, replicas] of Object.entries({ 'lobster-web': 2, 'lobster-api': 3, 'lobster-scheduler': 2 })) {
      const spec = find('Deployment', name);
      expect(spec.replicas).toBe(replicas);
      expect(spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } });
      expect(spec.template.spec.topologySpreadConstraints[0].labelSelector).toEqual(spec.selector);
      expect(find('PodDisruptionBudget', name)).toEqual({ maxUnavailable: 1, selector: spec.selector });
    }
    const scheduler = find('Deployment', 'lobster-scheduler').template.spec.containers[0];
    expect(scheduler.args).toEqual(['--scheduler']);
    expect(scheduler.livenessProbe.httpGet.path).toBe('/livez');
    expect(scheduler.readinessProbe.httpGet.path).toBe('/readyz');
    for (const name of ['lobster-u-alpha', 'lobster-u-beta']) {
      const worker = find('Deployment', name);
      expect(worker.replicas).toBe(1);
      expect(worker.strategy).toEqual({ type: 'Recreate' });
      expect(worker.template.spec.volumes).toContainEqual({ name: 'history', persistentVolumeClaim: { claimName: name } });
    }
    const elastic = render({ CONTROL_REPLICAS: '2', CONTROL_MAX_REPLICAS: '5', SCHEDULER_MAX_REPLICAS: '3' });
    const autoscalers = elastic.filter(d => d.kind === 'HorizontalPodAutoscaler');
    expect(autoscalers.map(d => d.metadata.name)).toEqual(['lobster-api','lobster-scheduler']);
    expect(autoscalers[0].spec).toMatchObject({ minReplicas:2,maxReplicas:5,scaleTargetRef:{ name:'lobster-api' } });
    expect(elastic.find(d => d.kind === 'Deployment' && d.metadata.name === 'lobster-api').spec.replicas).toBeUndefined();
    expect(find('Deployment','lobster-u-alpha').template.spec.containers[0].env)
      .toContainEqual({ name:'MODEL_CONTROL_URL', value:'http://lobster-api:8080' });
    expect(() => render({ WEB_REPLICAS:'3',WEB_MAX_REPLICAS:'2' })).toThrow();
    for (const value of ['0', '2.5', '17']) expect(() => render({ CONTROL_REPLICAS: value })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test('the drill generator isolates credentials, pods, service routing and bounded load', () => {
  const image = 'example.invalid/lobster-control:test';
  const make = (options = {}) => execFileSync(process.execPath,['deploy/rehearsal.ts'],{
    encoding:'utf8', stdio:'pipe', env:{...process.env,DRILL_IMAGE:image,DRILL_REQUESTS:'50',DRILL_CONCURRENCY:'4',
      METRICS_TOKEN:'production-canary', DATABASE_URL:'postgres://production-canary',PLATFORM_USERS:'production-canary',...options},
  });
  const yaml = make();
  expect(yaml).not.toContain('production-canary');
  const docs = parseAllDocuments(yaml).map(doc=>doc.toJS());
  const ns = docs[0].metadata.name;
  expect(ns).toMatch(/^lobster-drill-[a-f0-9]{12}$/);
  expect(make()).not.toContain(ns);
  expect(docs.slice(1).every(d=>d.metadata.namespace === ns)).toBe(true);
  expect(docs.every(d=>['Namespace','Secret','ConfigMap','Service','Deployment','Job'].includes(d.kind))).toBe(true);
  const pods = docs.filter(d=>d.spec?.template).map(d=>d.spec.template.spec);
  expect(pods).toHaveLength(4);
  for (const pod of pods) {
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.containers[0].securityContext.allowPrivilegeEscalation).toBe(false);
    expect(pod.volumes.every((v:object)=>'emptyDir' in v || 'configMap' in v)).toBe(true);
  }
  expect(docs.find(d=>d.kind==='Service' && d.metadata.name==='lobster-u-probe').spec.ports)
    .toEqual([{port:8080,targetPort:8081}]);
  expect(docs.find(d=>d.kind==='Job').spec).toMatchObject({backoffLimit:0,activeDeadlineSeconds:420});
  expect(()=>make({DRILL_REQUESTS:'10001'})).toThrow();
  expect(()=>make({DRILL_CONCURRENCY:'0'})).toThrow();
});
