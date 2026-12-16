import { execFileSync } from 'node:child_process';

import { expect, test } from 'vitest';
import { parseAllDocuments } from 'yaml';

function render(command: string, target = 'drill', dump = 'platform-20261214T010000Z.dump') {
  const text = execFileSync(process.execPath, ['deploy/recovery.ts', command], {
    encoding: 'utf8', stdio: 'pipe', env: { ...process.env, NS: 'production', RESTORE_NS: target,
      DUMP_FILE: dump, BACKUP_NAME: 'lobster-production-20261214020000', VELERO_NAMESPACE: 'velero' },
  });
  return parseAllDocuments(text).map(doc => doc.toJS());
}

test('backup and recovery workloads isolate credentials, data and target namespace', () => {
  const [volume, cron, schedule] = render('schedule');
  expect(cron.spec.concurrencyPolicy).toBe('Forbid');
  const backup = cron.spec.jobTemplate.spec.template.spec;
  expect(backup.automountServiceAccountToken).toBe(false);
  expect(backup.volumes[0].persistentVolumeClaim.claimName).toBe(volume.metadata.name);
  expect(backup.containers[0].env[0].valueFrom.secretKeyRef.name).toBe('lobster-platform');
  expect(schedule.spec.template.includedNamespaces).toEqual(['production']);
  const [volumes] = render('volumes');
  expect(volumes.spec.namespaceMapping).toEqual({ production: 'drill' });
  expect(volumes.spec.includedResources).not.toContain('deployments');
  const [job] = render('database');
  expect(job.metadata.namespace).toBe('drill');
  const restore = job.spec.template.spec.containers[0];
  expect(restore.volumeMounts[0].readOnly).toBe(true);
  expect(restore.env[0].valueFrom.secretKeyRef.name).toBe('lobster-restore-db');
  expect(() => render('volumes', 'production')).toThrow();
  expect(() => render('database', 'production')).toThrow();
  expect(() => render('database', 'drill', '../other.dump')).toThrow();
});
