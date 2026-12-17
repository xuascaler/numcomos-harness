import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { stringify } from 'yaml';

// Generate an isolated, disposable stack. Do not read platform.env, kubeconfig or a tenant's credentials.
const image = process.env.DRILL_IMAGE;
if (!image || !/^[a-z0-9][a-zA-Z0-9.:_/@-]{1,240}$/.test(image)) throw new Error('Set DRILL_IMAGE to the control image');
function bounded(key: string, fallback: number, max: number) {
  const n = Number(process.env[key] ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + key);
  return String(n);
}
const count = bounded('DRILL_REQUESTS',500,10000);
const concurrency = bounded('DRILL_CONCURRENCY',8,64);
const namespace = 'lobster-drill-' + randomBytes(6).toString('hex');
const metadata = (name: string) => ({name, namespace});
const random = () => randomBytes(32).toString('hex');
const password = random(), login = random();
const owner = 'probe';
const platform = 'test-platform';
const worker = 'lobster-u-' + owner;
const job = 'lobster-drill';
const api = 'lobster-api';
const database = 'drill-postgres';
const source = (path: string) => readFileSync(new URL(path,import.meta.url),'utf8');
const docs: object[] = [
  { apiVersion:'v1', kind:'Namespace', metadata:{name:namespace,labels:{'lobster-drill':'true'}} },
  { apiVersion:'v1', kind:'Secret', metadata:metadata(database), stringData:{POSTGRES_PASSWORD:password} },
  { apiVersion:'v1', kind:'Secret', metadata:metadata(platform), stringData:{
    DATABASE_URL:'postgres://postgres:' + password + '@' + database + ':5432/postgres',
    PLATFORM_USERS:JSON.stringify([{id:owner,workerToken:random(),loginHash:createHash('sha256').update(login).digest('hex')}]),
    PLATFORM_ADMINS:owner, METRICS_TOKEN:random(),
  } },
  { apiVersion:'v1', kind:'Secret', metadata:metadata(job), stringData:{DRILL_LOGIN:login} },
  { apiVersion:'v1', kind:'ConfigMap', metadata:metadata(job),
    data:{'drill.ts':source('./drill.ts'),'contract.ts':source('../contract.ts')} },
];
function service(name: string, app: string, port: number, targetPort = port) {
  docs.push({apiVersion:'v1',kind:'Service',metadata:metadata(name),spec:{selector:{app},ports:[{port,targetPort}]}});
}
service(database,database,5432);
service(api,api,8080);
service(worker,job,8080,8081);
function pod(name: string, container: object, volumes: object[] = [], uid = 1000) {
  return { metadata:{labels:{app:name}}, spec:{
    automountServiceAccountToken:false, enableServiceLinks:false,
    securityContext:{runAsNonRoot:true,runAsUser:uid,fsGroup:uid,seccompProfile:{type:'RuntimeDefault'}},
    volumes, containers:[{name, securityContext:{allowPrivilegeEscalation:false,readOnlyRootFilesystem:true,capabilities:{drop:['ALL']}},
      resources:{ requests:{cpu:'100m',memory:'96Mi'},limits:{cpu:'1',memory:'512Mi'} }, ...container}],
  } };
}
function deployment(name: string, replicas: number, template: ReturnType<typeof pod>) {
  docs.push({apiVersion:'apps/v1',kind:'Deployment',metadata:metadata(name),spec:{
    replicas,selector:{matchLabels:{app:name}},strategy:{type:'Recreate'},template,
  }});
}
const secret = (name: string) => ({secretRef:{name}});
deployment(database,1,pod(database,{
  image:'postgres:17-alpine',envFrom:[secret(database)],env:[{name:'PGDATA',value:'/data/pg'}],
  volumeMounts:[{name:'data',mountPath:'/data'},{name:'socket',mountPath:'/var/run/postgresql'},{name:'tmp',mountPath:'/tmp'}],
  readinessProbe:{exec:{command:['pg_isready','-U','postgres']},periodSeconds:2},
}, ['data','socket','tmp'].map(name=>({name,emptyDir:{}})),70));

const offline = {name:'KUBERNETES_SERVICE_HOST',value:''};
const common = { image,imagePullPolicy:'IfNotPresent',envFrom:[secret(platform)],env:[offline] };
for (const name of [api,'lobster-scheduler']) {
  deployment(name,name === api ? 2 : 1,pod(name,{
    ...common, args:name === api ? [] : ['--scheduler'],
    readinessProbe:{httpGet:{path:'/readyz',port:8080},periodSeconds:3,timeoutSeconds:2},
  }));
}
const runner = pod(job,{
  ...common,envFrom:[secret(platform),secret(job)],
  env:[offline,{name:'DRILL_NAMESPACE',valueFrom:{fieldRef:{fieldPath:'metadata.namespace'}}},
    {name:'DRILL_REQUESTS',value:count},{name:'DRILL_CONCURRENCY',value:concurrency}],
  command:['node','/exercise/deploy/drill.ts'],volumeMounts:[{name:'script',mountPath:'/exercise',readOnly:true}],
},[{name:'script',configMap:{name:job,items:[{key:'drill.ts',path:'deploy/drill.ts'},{key:'contract.ts',path:'contract.ts'}]}}]);
docs.push({apiVersion:'batch/v1',kind:'Job',metadata:metadata(job),spec:{
  backoffLimit:0,activeDeadlineSeconds:420,template:{...runner,spec:{...runner.spec,restartPolicy:'Never'}},
}});
process.stderr.write('Drill namespace ' + namespace + '\n');
process.stdout.write(docs.map(doc => stringify(doc,{aliasDuplicateObjects:false})).join('---\n'));
