import { stringify } from 'yaml';

const env = process.env;
const ns = env.NS ?? '';
const valid = (value: string) => /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(value);
const velero = env.VELERO_NAMESPACE || 'velero';
const target = env.RESTORE_NS || '';
const backup = env.BACKUP_NAME || '';
const mode = process.argv[2];
if (!valid(ns) || !valid(velero)) throw new Error('Set NS and VELERO_NAMESPACE');
const dump = `set -eu
umask 077
cd /backup
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="platform-$stamp.dump"
pg_dump --format=custom --no-owner --no-acl --exclude-table-data=lobster_sessions --exclude-table-data=lobster_flows --exclude-table-data=lobster_requests --exclude-table-data=lobster_service_heartbeats --exclude-table-data=lobster_model_calls --exclude-table-data=lobster_ops_alerts --file="$file.part" "$DATABASE_URL"
pg_restore --list "$file.part" >/dev/null
mv "$file.part" "$file"
sha256sum "$file" >"$file.sha256.part"
mv "$file.sha256.part" "$file.sha256"
echo "$file"
find /backup -maxdepth 1 -type f -name 'platform-*.dump*' -mtime +7 -delete`;
const restore = `set -eu
cd /backup
sha256sum -c "$FILE.sha256"
test "$(psql -XAt -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")" = 0
pg_restore --exit-on-error --single-transaction --no-owner --no-acl --dbname="$DATABASE_URL" "$FILE"
psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL" <<'SQL'
BEGIN;
UPDATE lobster_runtimes r SET paused=true, checked=0, metrics=NULL, next_due=NULL,
  sleeping=(to_jsonb(r)->>'change_id' IS NOT NULL),
  generation=CASE WHEN to_jsonb(r)->>'change_id' IS NOT NULL THEN generation END;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='lobster_runtimes'::regclass AND attname='operation_id') THEN
    UPDATE lobster_runtimes SET operation_id=NULL,operation_kind=NULL,operation_until=NULL,failed_operation=NULL,
      starting=false,waking=false;
  END IF;
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='lobster_runtimes'::regclass AND attname='prewarm_at') THEN
    UPDATE lobster_runtimes SET queued_start=NULL,warm_until=0,prewarm_at=0,hits=0,window_start=0,retry_at=0,faults=0;
  END IF;
END $$;
DELETE FROM lobster_sessions;
DELETE FROM lobster_flows;
DELETE FROM lobster_requests;
COMMIT;
SQL`;

const volume = 'lobster-dumps';
function job(recovery: boolean) {
  const file = env.DUMP_FILE ?? '';
  if (recovery && !/^platform-\d{8}T\d{6}Z\.dump$/.test(file)) throw new Error('Set DUMP_FILE');
  const name = recovery ? 'lobster-restore' : 'lobster-dump';
  return { backoffLimit: 0, activeDeadlineSeconds: 1800, template: { spec: {
    restartPolicy: 'Never', automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [{ name, image: 'postgres:17-alpine', command: ['sh','-c', recovery ? restore : dump],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      env: [{ name: 'DATABASE_URL', valueFrom: { secretKeyRef: {
        name: recovery ? 'lobster-restore-db' : 'lobster-platform', key: 'DATABASE_URL',
      } } }, ...(recovery ? [{ name: 'FILE', value: file }] : [])],
      volumeMounts: [{ name: 'dumps', mountPath: '/backup', readOnly: recovery }],
    }], volumes: [{ name: 'dumps', persistentVolumeClaim: { claimName: volume } }],
  } } };
}
const resources = ['persistentvolumeclaims', 'persistentvolumes', 'secrets'];
function generate() {
  if (mode === 'schedule') return [
    { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: volume, namespace: ns },
      spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } } } },
    { apiVersion: 'batch/v1', kind: 'CronJob', metadata: { name: 'lobster-dump', namespace: ns },
      spec: { schedule: '0 1 * * *', timeZone: 'Etc/UTC', concurrencyPolicy: 'Forbid',
        jobTemplate: { spec: job(false) } } },
    { apiVersion: 'velero.io/v1', kind: 'Schedule', metadata: { name: 'lobster-' + ns, namespace: velero },
      spec: { schedule: '0 2 * * *', template: { includedNamespaces: [ns], includedResources: resources,
        snapshotVolumes: true, ttl: '336h0m0s' } } },
  ];
  if (!valid(target) || target === ns) throw new Error('Use a separate RESTORE_NS');
  if (mode === 'volumes' && valid(backup)) return [{ apiVersion: 'velero.io/v1', kind: 'Restore',
    metadata: { name: 'lobster-' + target, namespace: velero },
    spec: { backupName: backup, includedNamespaces: [ns], namespaceMapping: { [ns]: target },
      restorePVs: true, includedResources: resources },
  }];
  if (mode === 'database') return [{ apiVersion: 'batch/v1', kind: 'Job',
    metadata: { name: 'lobster-restore', namespace: target }, spec: job(true) }];
  throw new Error('Expected schedule, volumes (with BACKUP_NAME) or database');
}
process.stdout.write(generate().map(doc => stringify(doc)).join('---\n'));
