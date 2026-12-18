import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

import { parseAllDocuments, stringify } from 'yaml';

import { ManagedWeb, publicOrigin } from '../../../src/shared/localWeb/managed.ts';
import { hash, owners, service } from '../api/tenants.ts';

const Command = { init: 'init', add: 'add', compose: 'compose', cluster: 'cluster' } as const;
const [command, ...ids] = process.argv.slice(2);
const secret = () => randomBytes(32).toString('hex');
const root = new URL('../private/', import.meta.url);
const save = (name: string, content: string) =>
  writeFileSync(new URL(name, root), content + '\n', { mode: 0o600, flag: 'wx' });

const platformFile = new URL('platform.env', root);
if (command === Command.init || command === Command.add) {
  if (!ids.length) throw new Error('Supply at least one account ID');
  const existing = command === Command.add ? readFileSync(platformFile, 'utf8') : '';
  const previous = existing ? owners(parseEnv(existing).PLATFORM_USERS ?? '') : [];
  const accounts = ids.map(id => ({ id, login: secret(), workerToken: secret() }));
  const users = owners(JSON.stringify([...previous, ...accounts.map(({ id, login, workerToken }) =>
    ({ id, loginHash: hash(login), workerToken }))]));
  const setting = 'PLATFORM_USERS=' + JSON.stringify(users);
  if (command === Command.init) {
    mkdirSync(root, { mode: 0o700 });
    const password = secret();
    save('database.env', 'POSTGRES_PASSWORD=' + password);
    save('platform.env', setting + '\nPLATFORM_ADMINS=' + ids[0] + '\nRESERVED_RUNTIMES=\nDATABASE_URL=postgres://postgres:' + password + '@database:5432/postgres');
  }
  for (const { id, login, workerToken } of accounts) {
    save(id + '.login', login);
    save(service(id) + '.env', 'WEB_TOKEN=' + workerToken +
      '\nMODEL=\nMODEL_API_KEY=\nMODEL_ENDPOINT=\nMODEL_ALLOWLIST=\nMODEL_PRICING={}\nMCP_SERVERS=[]\nMCP_ALLOWED_TOOLS=');
  }
  if (command === Command.add) {
    if (!/^PLATFORM_USERS=/m.test(existing)) throw new Error('Missing PLATFORM_USERS');
    save('platform.env.new', existing.trimEnd().replace(/^PLATFORM_USERS=.*$/m, setting));
    renameSync(new URL('platform.env.new', root), platformFile);
  }
  console.log('Generated private/ credentials. Configure each worker model before starting.');
  process.exit(0);
}

const config = parseEnv(readFileSync(platformFile, 'utf8'));
const tenants = owners(config.PLATFORM_USERS ?? '');
const names = tenants.map(u => service(u.id));
const managed = config.LOBSTER_WEB_MANAGED === '1';
const origin = managed ? publicOrigin(config.PUBLIC_ORIGIN ?? '').origin : '';
const port = managed ? ManagedWeb.Port : 8080;
const targets = { web: 'frontend', api: managed ? 'managed' : 'backend', control: 'control' } as const;
function runtimeEnv(id: string): Record<string, string> {
  return managed ? { RUNTIME_OWNER: id, PUBLIC_ORIGIN: origin, LOBSTER_WEB_MANAGED: '1', MODEL_CONTROL_URL: 'http://lobster-api:8080' }
    : { RUNTIME_OWNER: id, MODEL_CONTROL_URL: 'http://lobster-api:8080' };
}
function compose() {
  const build = (target: string) => ({ context: '../..', dockerfile: 'apps/web/Dockerfile', target });
  const manager = {
    build: build(targets.control), env_file: ['./private/platform.env'], restart: 'unless-stopped',
    depends_on: { database: { condition: 'service_healthy' } },
    ...(managed && { networks: ['default', ...names] }),
  };
  return {
    services: {
      database: {
        image: 'postgres:17-alpine', env_file: ['./private/database.env'], restart: 'unless-stopped',
        volumes: ['platform-db:/var/lib/postgresql/data'],
        healthcheck: { test: ['CMD', 'pg_isready', '-U', 'postgres'], interval: '3s', retries: 20 },
      },
      'lobster-api': managed ? { ...manager, ports: ['127.0.0.1:8080:8080'] } : manager,
      'lobster-scheduler': { ...manager, command: ['--scheduler'] },
      ...(!managed && { 'lobster-web': { build: build(targets.web), restart: 'unless-stopped',
        ports: ['127.0.0.1:8080:8080'], depends_on: ['lobster-api'] } }),
      ...Object.fromEntries(tenants.map(({ id }) => {
        const name = service(id);
        return [name, {
          build: build(targets.api), restart: 'unless-stopped', stop_grace_period: '200s',
          env_file: ['./private/' + name + '.env'], environment: runtimeEnv(id),
          ...(managed && { networks: [name] }),
          volumes: [name + ':/data'], read_only: true, tmpfs: ['/tmp'],
        }];
      })),
    },
    volumes: Object.fromEntries(['platform-db', ...names].map(name => [name, {}])),
    ...(managed && { networks: Object.fromEntries(['default', ...names].map(name => [name, {}])) }),
  };
}

function cluster() {
  const registry = process.env.IMAGE_PREFIX;
  const tag = process.env.IMAGE_TAG;
  if (!registry || !tag) throw new Error('Set IMAGE_PREFIX and IMAGE_TAG');
  const base = parseAllDocuments(readFileSync(new URL('./k8s.yaml', import.meta.url), 'utf8')).map(doc => doc.toJS());
  function template(kind: string, name: string, source = 'lobster-api') {
    const doc = structuredClone(base.find(item => item.kind === kind && item.metadata.name === source));
    doc.metadata.name = name;
    if (kind === 'Service') doc.spec.selector.app = name;
    if (kind === 'Deployment') {
      doc.spec.selector.matchLabels.app = name;
      doc.spec.template.metadata.labels.app = name;
      doc.spec.template.spec.containers[0].image = registry + '/' + source + ':' + tag;
    }
    return doc;
  }

  const replicas = (key: string) => {
    const raw = process.env[key] ?? '1';
    if (!/^(?:[1-9]|1[0-6])$/.test(raw)) throw new Error(key + ' must be an integer from 1 to 16');
    return Number(raw);
  };
  // Only stateless deployments may overlap. Each tenant still owns a single RWO volume.
  function replicated(name: string, key: string, source = 'lobster-api') {
    const deployment = template('Deployment', name, source);
    const { spec } = deployment;
    spec.replicas = replicas(key);
    spec.minReadySeconds = 5;
    spec.strategy = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } };
    const pod = spec.template.spec;
    const container = pod.containers[0];
    container.startupProbe ??= { ...container.readinessProbe, periodSeconds: 5, failureThreshold: 24 };
    container.livenessProbe ??= { ...container.readinessProbe };
    pod.topologySpreadConstraints = [{
      maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway',
      labelSelector: spec.selector,
    }];
    const maximum = process.env[key.replace('_REPLICAS', '_MAX_REPLICAS')];
    if (maximum !== undefined) {
      const maxReplicas = replicas(key.replace('_REPLICAS', '_MAX_REPLICAS'));
      if (maxReplicas < spec.replicas) throw new Error('Maximum replicas below minimum');
      docs.push({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name }, spec: {
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name }, minReplicas: spec.replicas, maxReplicas,
        metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
        behavior: { scaleDown: { stabilizationWindowSeconds: 300 } },
      } });
    }
    docs.push(deployment);
    if (spec.replicas > 1) {
      docs.push({ apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name },
        spec: { maxUnavailable: 1, selector: spec.selector } });
    }
    if (maximum !== undefined) delete spec.replicas;
    return pod;
  }

  const configurable = config.K8S_ADMIN_SETTINGS === 'true';
  const providers = configurable && !!config.ADMIN_MODEL_ENDPOINTS?.trim();
  const account = 'lobster-manager';
  const rbac = { apiVersion: 'rbac.authorization.k8s.io/v1', metadata: { name: account } };
  const docs = [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: account } },
    { ...rbac, kind: 'Role', rules: [{ apiGroups: ['apps'], resources: ['deployments/scale'],
      resourceNames: names, verbs: ['patch'] }] },
    { ...rbac, kind: 'RoleBinding', subjects: [{ kind: 'ServiceAccount', name: account }],
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: account } },
    ...(!managed ? [template('Service', 'lobster-web', 'lobster-web')] : []),
    template('Service', 'lobster-api'),
  ];
  if (!managed) replicated('lobster-web', 'WEB_REPLICAS', 'lobster-web');
  const operator = 'lobster-operator';
  if (configurable) {
    const metadata = { name: operator };
    const apiVersion = rbac.apiVersion;
    docs.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata },
      { apiVersion, kind: 'Role', metadata, rules: [
        { apiGroups: ['apps'], resources: ['deployments', 'deployments/scale'], resourceNames: names, verbs: ['patch'] },
        ...(providers ? [{ apiGroups: [''], resources: ['secrets'],
          resourceNames: names.map(name => name + '-model'), verbs: ['patch'] }] : []),
      ] },
      { apiVersion, kind: 'RoleBinding', metadata, subjects: [{ kind: 'ServiceAccount', name: operator }],
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: operator } });
  }
  for (const name of ['lobster-api', 'lobster-scheduler']) {
    const pod = replicated(name, name === 'lobster-api' ? 'CONTROL_REPLICAS' : 'SCHEDULER_REPLICAS');
    pod.automountServiceAccountToken = true;
    pod.serviceAccountName = configurable && name === 'lobster-api' ? operator : account;
    delete pod.volumes;
    const container = pod.containers[0];
    delete container.volumeMounts;
    container.image = registry + '/lobster-control:' + tag;
    container.envFrom = [{ secretRef: { name: 'lobster-platform' } }];
    container.resources = { requests: { cpu: '50m', memory: '96Mi' }, limits: { cpu: '1', memory: '384Mi' } };
    if (name === 'lobster-scheduler') {
      container.args = ['--scheduler'];
      container.startupProbe.httpGet.path = '/livez';
    }
  }
  for (const { id } of tenants) {
    const name = service(id);
    const deployment = template('Deployment', name);
    const pod = deployment.spec.template.spec;
    pod.volumes.find((v: { name: string }) => v.name === 'history').persistentVolumeClaim.claimName = name;
    const worker = pod.containers[0];
    worker.envFrom = [{ secretRef: { name } }];
    if (providers) {
      const override = name + '-model';
      docs.push({ apiVersion: 'v1', kind: 'Secret', metadata: { name: override }, type: 'Opaque' });
      worker.envFrom.push({ secretRef: { name: override } });
    }
    worker.env = Object.entries(runtimeEnv(id)).map(([name, value]) => ({ name, value }));
    const userService = template('Service', name);
    if (managed) {
      deployment.spec.replicas = 0;
      worker.image = registry + '/lobster-local-web:' + tag;
      worker.ports = [{ containerPort: port }];
      for (const probe of [worker.startupProbe, worker.readinessProbe, worker.livenessProbe]) {
        probe.httpGet.port = port;
      }
      userService.spec.ports = [{ port, targetPort: port }];
    }
    docs.push(template('PersistentVolumeClaim', name, 'lobster-history'), userService, deployment,
      { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name },
        spec: { podSelector: { matchLabels: { app: name } }, policyTypes: ['Ingress'],
          ingress: [{ from: [{ podSelector: { matchExpressions: [
            { key: 'app', operator: 'In', values: ['lobster-api', 'lobster-scheduler'] },
          ] } }], ports: [{ protocol: 'TCP', port }] }] } });
  }
  return docs;
}

const yaml = (doc: unknown) => stringify(doc, { aliasDuplicateObjects: false });
if (command === Command.compose) process.stdout.write(yaml(compose()));
else if (command === Command.cluster) process.stdout.write(cluster().map(yaml).join('---\n'));
else throw new Error('Expected init, add, compose or cluster');
