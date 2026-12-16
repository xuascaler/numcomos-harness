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
          IMAGE_TAG: 'test', WEB_REPLICAS: undefined, CONTROL_REPLICAS: undefined, SCHEDULER_REPLICAS: undefined, ...overrides },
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
    for (const value of ['0', '2.5', '17']) expect(() => render({ CONTROL_REPLICAS: value })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
