import { useEffect, useState } from 'react';

import { ChangeState, type Fleet, Ops, Route } from '../contract';
import { PluginEvent } from '../uiPlugins';
import { DeliveryStatus } from './DeliveryStatus';
import { Monitor } from './Monitor';
import { operationId } from './operationId';
import { Providers } from './Providers';
import { ResourceCenter } from './ResourceCenter';
import { useVisibleRevision } from './visibility';

const en = {
  monitor: 'Operations alerts', governance: 'Data governance', archiveDays: 'Archive after (days)', usageDays: 'Keep detailed usage (days)',
  summaries: 'Daily summaries', inactive: 'Disabled', waitingData: 'No sample yet',
  storageHint: 'Latest sample per account, including sleeping workers. Sizes cover snapshot content only. Configure retention and workspace quotas in the worker environment.',
  resources: 'Budgets and billing', modelBudget: 'Change budget policy', dispatch: 'Scheduler',
  polling: 'Checking', queuedStarts: 'Awaiting start', startingCount: 'Starting', warm: 'Kept warm',
  faults: 'Check failures', overdue: 'Past due', lag: 'Oldest delay (s)', snapshots: 'Snapshots / unique blobs',
  archivedEvents: 'Packed events', snapshotSize: 'Stored / original', workspace: 'Workspace quota',
  services: 'Platform services', controls: 'Control replicas', schedulers: 'Scheduler replicas', requests: 'Active requests',
  changes: 'Pending changes', pendingAlerts: 'Queued UI alerts', heartbeat: 'Last scheduler heartbeat',
  noScheduler: 'No scheduler heartbeat in 35 seconds. Check scheduler pods and database connectivity.',
  [PluginEvent.alert]: 'UI rollout alert', [PluginEvent.autoRollback]: 'Automatic UI rollback',
  'ui-plugin.stage': 'Start UI rollout', 'ui-plugin.audience': 'Adjust UI audience', 'ui-plugin.promote': 'Promote UI release',
  'ui-plugin.withdraw': 'Withdraw UI rollout', 'ui-plugin.restore': 'Restore UI release',
  'ui-plugin.publish': 'Publish UI plugin', 'ui-plugin.enable': 'Enable UI plugin', 'ui-plugin.disable': 'Disable UI plugin',
  'ui-plugin.rollback': 'Roll back UI plugin', 'ui-plugin.remove': 'Uninstall UI plugin',
  queue: 'Model slots', queued: 'Queued', polls: 'Polls / while asleep', source: 'Provider', admitted: 'Turns admitted',
  withdrawn: 'Cancelled in queue', wait: 'Total wait (ms)',
  configIntent: 'Configuration requested', configRejected: 'Change rejected', applying: 'Applying configuration',
  confirmApplied: 'Confirm applied', confirmNotApplied: 'Confirm not applied', waking: 'Starting',
  reconcile: 'Verify the lobster-change label and actual settings in Kubernetes before confirming. Wake is blocked.',
  deliveryRate: 'File delivery · 24h', missing: 'Missing files · 24h', denied: 'Denied · 24h', timeouts: 'Timed out · 24h',
  providers: 'Model providers', assign: 'Assign provider', saveProvider: 'Save provider', deleteProvider: 'Delete provider',
  discoverModels: 'List models', testProvider: 'Test provider',
  quota: 'Set CPU and memory limits', provider: 'Update endpoint and key', resetProvider: 'Restore deployment credentials',
  settings: 'Deployment settings', asleepOnly: 'Put the runtime to sleep first. Changes apply on wake.',
  secret: 'New API key', endpoint: 'Model endpoint', cpu: 'CPU (m)', ram: 'Memory (MiB)',
  limits: 'Configured limits', webhook: 'Webhook alerts enabled', invalid: 'Invalid settings. Check limits and endpoint.',
  overview: 'Runtimes', usage: 'Model usage', audit: 'Audit log', refresh: 'Refresh', find: 'Filter by account',
  online: 'Online', health: 'Healthy', running: 'Running', review: 'Needs review', success: 'Execution completion · 24h',
  errors: 'Failed · 24h', off: 'Disabled', stale: 'No recent report', asleep: 'Sleeping', paused: 'Schedules paused',
  scheduled: 'Scheduled tasks', due: 'Next due', recent: 'Last 10 runs', tools: 'Recent tools', model: 'Set model',
  default: 'Deployment default', pending: 'Pending', memory: 'Memory', disk: 'Volume', sampled: 'Last report',
  pause: 'Pause schedules', resume: 'Resume schedules', sleep: 'Sleep', wake: 'Wake', restart: 'Restart',
  confirm: 'Apply this change?', busy: 'Runtime busy, due soon or unavailable. Refresh and retry.',
  failed: 'Unable to load or update. Check access and service health.', saved: 'Change accepted.',
  empty: 'No records', user: 'Account', calls: 'Calls', input: 'Input tokens', output: 'Output tokens',
  cost: 'Est. USD', when: 'Time', who: 'Actor', what: 'Action', target: 'Target', id: 'Model',
  policy: 'Last 24h of DSH usage for accounts with fresh reports. Missing usage is excluded. Prices use current rates.',
  hint: 'Updates every 15s. Sleeping and stale runtimes show their last sample. Execution counts completed and failed runs. Delivery counts verified and missing files.',
  auditHint: 'Latest 100 events. Filter by actor or target.', stop: 'Health data unavailable',
  chat: 'Chat', task: 'Task', warning: 'Resource usage above 90%', yes: 'Active', no: 'Inactive',
  login: 'Token login', logout: 'Sign out', sso: 'SSO login', save: 'Update account', rotate: 'Issue token',
  revoke: 'Revoke credentials', install: 'Install', remove: 'Uninstall', publish: 'Publish', retire: 'Withdraw',
};
const zh: typeof en = {
  monitor: '运维告警', governance: '数据治理', archiveDays: '事件归档天数', usageDays: '用量明细保留天数', summaries: '日汇总记录',
  inactive: '未启用', waitingData: '暂无采样',
  storageHint: '展示各账号最近一次采样，包含已休眠的账号。存储量仅统计交付快照内容。归档周期和工作区配额在用户运行时环境中配置。',
  resources: '预算与账单', modelBudget: '修改模型预算', dispatch: '调度概览',
  polling: '检查中', queuedStarts: '等待启动', startingCount: '启动中', warm: '保温中', faults: '检查失败',
  overdue: '到期未调度', lag: '最久延迟（秒）', snapshots: '快照数 / 去重后', archivedEvents: '已压缩事件',
  snapshotSize: '存储量 / 原始量', workspace: '工作区配额',
  services: '平台服务', controls: '控制服务副本', schedulers: '调度服务副本', requests: '活跃请求',
  changes: '待处理配置', pendingAlerts: '待投递插件告警', heartbeat: '调度器最近心跳',
  noScheduler: '近 35 秒没有收到调度器心跳，请检查调度器 Pod 和数据库连接。',
  [PluginEvent.alert]: '灰度异常告警', [PluginEvent.autoRollback]: '灰度自动回滚',
  'ui-plugin.stage': '灰度发布界面插件', 'ui-plugin.audience': '调整灰度范围', 'ui-plugin.promote': '全量发布界面插件',
  'ui-plugin.withdraw': '撤回灰度版', 'ui-plugin.restore': '恢复界面插件历史版本',
  'ui-plugin.publish': '发布界面插件', 'ui-plugin.enable': '启用界面插件', 'ui-plugin.disable': '停用界面插件',
  'ui-plugin.rollback': '回滚界面插件', 'ui-plugin.remove': '卸载界面插件',
  queue: '模型并发', queued: '排队中', polls: '观察请求 / 休眠期间', source: '供应商', admitted: '获准轮次',
  withdrawn: '排队取消', wait: '总等待毫秒',
  configIntent: '已登记配置变更', configRejected: '配置变更被拒绝', applying: '配置下发中',
  confirmApplied: '确认已生效', confirmNotApplied: '确认未生效', waking: '正在唤醒',
  reconcile: '唤醒已暂停。请核对 Kubernetes 的 lobster-change 标签及实际配置，确认结果后再操作。',
  deliveryRate: '24 小时文件交付率', missing: '24 小时缺失文件', denied: '24 小时审批拒绝', timeouts: '24 小时审批超时',
  providers: '模型供应商', assign: '分配供应商', saveProvider: '保存供应商', deleteProvider: '删除供应商',
  discoverModels: '获取模型', testProvider: '测试供应商',
  quota: '设置 CPU 和内存上限', provider: '更新地址和密钥', resetProvider: '恢复部署凭据',
  settings: '部署设置', asleepOnly: '请先休眠运行环境，变更在唤醒时生效。',
  secret: '新 API 密钥', endpoint: '模型服务地址', cpu: 'CPU（毫核）', ram: '内存（MiB）',
  limits: '已配置上限', webhook: '已启用 Webhook 告警', invalid: '配置无效，请检查配额和地址。',
  overview: '运行环境', usage: '模型用量', audit: '审计日志', refresh: '刷新', find: '按账号筛选',
  online: '在线用户', health: '运行正常', running: '执行中', review: '待核对', success: '24 小时执行完成率',
  errors: '24 小时失败', off: '已停用', stale: '心跳过期', asleep: '休眠', paused: '已暂停调度',
  scheduled: '定时任务', due: '下次到期', recent: '最近 10 次执行', tools: '近期工具调用', model: '设置模型',
  default: '部署默认值', pending: '待生效', memory: '内存', disk: '卷空间', sampled: '上次上报',
  pause: '暂停调度', resume: '恢复调度', sleep: '休眠', wake: '唤醒', restart: '重启',
  confirm: '确认执行此操作？', busy: '运行环境正在使用、任务即将到期或状态已变化，请刷新后重试。',
  failed: '读取或更新失败，请检查权限和服务状态。', saved: '已接受变更。',
  empty: '暂无记录', user: '账号', calls: '调用次数', input: '输入 Token', output: '输出 Token',
  cost: '预估美元', when: '时间', who: '操作者', what: '操作', target: '对象', id: '模型',
  policy: '心跳正常的账号最近 24 小时 DSH 上报的用量，未上报的调用不计入。按当前配置单价估算。',
  hint: '每 15 秒刷新。休眠或心跳过期的环境显示上次采样。执行完成率按完成与失败次数计算，文件交付率按已核验与缺失次数计算。',
  auditHint: '最近 100 条事件，可按操作者或对象筛选。', stop: '暂无监控数据',
  chat: '对话', task: '任务', warning: '资源占用超过 90%', yes: '活跃', no: '离线',
  login: '令牌登录', logout: '退出', sso: '企业登录', save: '更新账号', rotate: '签发令牌',
  revoke: '撤销凭据', install: '安装', remove: '卸载', publish: '发布', retire: '下架',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const Tab = { overview: 'overview', monitor: 'monitor', providers: 'providers', usage: 'usage', resources: 'resources', governance: 'governance', audit: 'audit' } as const;
const accountName = (r: Runtime) => r.label && r.label !== r.owner ? r.label + ' · ' + r.owner : r.owner;
const date = (n: number | string | null) => Number(n) ? new Date(Number(n)).toLocaleString() : '—';
const bytes = (n: number | null) => n === null ? '—' :
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
const high = (used: number | null, max: number | null) => !!max && !!used && used / max > 0.9;
type Props = { request: (url: string, init?: RequestInit) => Promise<Response> };
type Runtime = Fleet['runtimes'][number];

export function Operations({ request }: Props) {
  const [data, setData] = useState<Fleet>();
  const [tab, select] = useState<keyof typeof Tab>(Tab.overview);
  const [filter, search] = useState('');
  const [busy, wait] = useState(false);
  const [message, notify] = useState('');
  const [revision, refresh] = useState(0);
  const visible = useVisibleRevision();
  useEffect(() => {
    if (busy || !visible) return;
    const controller = new AbortController();
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await (await request(Route.ops, { signal: controller.signal })).json();
        if (!controller.signal.aborted) setData(result);
      } catch {
        if (!controller.signal.aborted) { setData(undefined); notify(t('failed')); }
      } finally { loading = false; }
    };
    void load();
    const timer = setInterval(load, 15000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [request, busy, revision, visible]);
  async function apply(owner: string, action: typeof Ops[keyof typeof Ops], model?: string, settings?: object) {
    if (!confirm(owner + ' · ' + t(action) + (model ? ' · ' + model : '') + '\n' + t('confirm'))) return;
    wait(true);
    notify('');
    try {
      await request(Route.ops, { method: 'POST', body: JSON.stringify({ owner, action, model, operationId: operationId(), ...settings }) });
      notify(t('saved'));
    } catch (error) {
      notify(t(error instanceof Response ? error.status === 409 ? 'busy' : error.status === 400 ? 'invalid' : 'failed' : 'failed'));
    } finally { wait(false); }
  }
  const matches = (v: string) => v.toLowerCase().includes(filter.trim().toLowerCase());
  const rows = data?.runtimes.filter(r => matches(r.owner + ' ' + (r.label ?? ''))) ?? [];
  const stale = (r: Runtime) => !r.metrics || Date.now() - Number(r.checked) > 30000;
  const live = rows.filter(r => r.enabled && !r.sleeping && !stale(r));
  const sum = (items: Runtime[], key: 'done' | 'failed' | 'running' | 'review' | 'delivered' | 'missing' | 'denied' | 'timeouts') =>
    items.reduce((n, r) => n + (r.metrics?.[key] ?? 0), 0);
  const recent = rows.filter(r => r.enabled && !stale(r));
  const done = sum(recent, 'done'), failed = sum(recent, 'failed');
  const delivered = sum(recent, 'delivered'), missing = sum(recent, 'missing');
  const cards = {
    deliveryRate: delivered + missing ? Math.round(100 * delivered / (delivered + missing)) + '%' : '—',
    missing, denied: sum(recent, 'denied'), timeouts: sum(recent, 'timeouts'),
    online: rows.filter(r => r.online).length, health: live.length, running: sum(live, 'running'),
    review: sum(rows, 'review'), errors: failed, success: done + failed ? Math.round(100 * done / (done + failed)) + '%' : '—',
  };
  return <fieldset className="ops" disabled={busy}>
    <div className="bar">
      {Object.values(Tab).map(key => <button key={key} aria-current={tab === key} onClick={() => select(key)}>{t(key)}
        {key === Tab.monitor && !!data?.monitor?.alerts.length && <span className="alert-count">{data.monitor.alerts.length}</span>}</button>)}
      {tab !== Tab.providers && tab !== Tab.monitor && <input placeholder={t('find')} value={filter} onChange={e => search(e.target.value)} />}
      <button onClick={() => { notify(''); refresh(n => n + 1); }}>{t('refresh')}</button>
    </div>
    <output>{message}</output>
    {data && tab === Tab.providers && <Providers data={data} request={request} refresh={() => refresh(n => n + 1)} />}
    {data && tab === Tab.monitor && <Monitor sample={data.monitor} webhook={data.webhook} />}
    {data && tab === Tab.resources && <ResourceCenter request={request} filter={filter} revision={revision} percent={data.monitor?.limits.budgetPercent} />}
    {data && tab === Tab.governance && <section className="governance">
      <p>{t('storageHint')}</p>
      {rows.map(r => {
        const h = r.metrics?.history, q = r.metrics?.workspace;
        return <article key={r.owner}>
          <b>{accountName(r)}</b>
          <small> · {h ? date(h.at) : t('waitingData')} {r.sleeping && t('asleep')}</small>
          {q && high(q.used,q.limit) && <em role="alert"> · {t('warning')}</em>}
          {h && <div className="readings">
            <span>{t('workspace')} · {q ? bytes(q.used) + ' / ' + bytes(q.limit) : '—'}
              {q && <meter aria-label={t('workspace')} value={q.used} max={q.limit} high={q.limit * 0.9} optimum={0} />}</span>
            <span>{t('snapshots')} · {h.snapshots} / {h.blobs}</span>
            <span>{t('snapshotSize')} · {bytes(h.stored)} / {bytes(h.original)}</span>
            <span>{t('archivedEvents')} · {h.archived}</span>
            <span>{t('archiveDays')} · {h.archiveDays || t('inactive')}</span>
            <span>{t('usageDays')} · {h.usageDays || t('inactive')}</span>
            <span>{t('summaries')} · {h.summaries}</span>
          </div>}
        </article>;
      })}
    </section>}
    {data && tab === Tab.overview && <>
      {data.services && <section>
        <b>{t('services')}</b>
        <div className="cards">{(['controls', 'schedulers', 'requests', 'changes', 'pending'] as const).map(key =>
          <div key={key}><small>{t(key === 'pending' ? 'pendingAlerts' : key)}</small><div>{data.services![key]}</div></div>)}</div>
        <small>{t('heartbeat')} · {data.services.schedulerSeen ? new Date(data.services.schedulerSeen).toLocaleString() : '—'}</small>
        {!data.services.schedulers && <em role="alert">{t('noScheduler')}</em>}
      </section>}
      {data.dispatch && <section>
        <b>{t('dispatch')}</b>
        <div className="readings">{(['polling','queued','starting','warm','faults','overdue','lag'] as const).map(key =>
          <span key={key}>{t(key === 'queued' ? 'queuedStarts' : key === 'starting' ? 'startingCount' : key)} · {
            key === 'lag' ? Math.ceil(data.dispatch!.lag / 1000) : data.dispatch![key]}</span>)}</div>
      </section>}
      <div className="cards">{Object.entries(cards).map(([key, value]) =>
        <div key={key}><small>{t(key as keyof typeof cards)}</small><div>{value}</div></div>)}</div>
      <small>{t('hint')} {data.webhook && t('webhook')}</small>
      {rows.map(r => {
        const m = r.metrics;
        const warning = m && (high(m.memory, m.memoryLimit) || high(m.storage, m.capacity) || high(m.cpu, m.cpuLimit) ||
          (m.workspace && high(m.workspace.used, m.workspace.limit)));
        return <details key={r.owner}>
          <summary>{accountName(r)} · {t(!r.enabled ? 'off' : r.waking ? 'waking' : r.sleeping ? 'asleep' : stale(r) ? 'stale' : 'health')}
            {r.paused && ' · ' + t('paused')} {m?.model}
            {r.change && <em> · {t(r.change.state === ChangeState.applying ? 'applying' : 'review')}</em>}
            {!!m?.missing && <em> · {t('missing')} {m.missing}</em>}
            {!!m?.review && <em> · {t('review')} {m.review}</em>}
            {warning && <em> · {t('warning')}</em>}
          </summary>
          <small>{t(r.online ? 'yes' : 'no')} · {t('sampled')} {date(r.checked)} · {t('due')} {date(r.next_due)}</small>
          <small> · {t('polls')} {r.polls ?? 0} / {r.sleeping_polls ?? 0}</small>
          {r.change && <div>
            <b>{t(r.change.action)}</b> · <code>{r.change.operationId}</code>
            {r.change.endpoint && <div>{r.change.endpoint} {r.change.provider && ' · ' + r.change.provider + ' v' + r.change.revision}</div>}
            {r.change.cpu && <div>{r.change.cpu} m / {r.change.memory} MiB</div>}
            {r.change.state === ChangeState.review && <>
              <p>{t('reconcile')}</p>
              <code>{r.change.action === Ops.quota ? 'Deployment / lobster-u-' + r.owner : 'Secret / lobster-u-' + r.owner + '-model'}</code>
              {data.configurable && [Ops.confirmApplied, Ops.confirmNotApplied].map(action =>
                <button key={action} onClick={() => apply(r.owner, action, undefined, { operationId: r.change!.operationId })}>
                  {t(action)}
                </button>)}
            </>}
          </div>}
          {r.enabled && !r.change && !r.waking && <div>
            <button onClick={() => apply(r.owner, r.paused ? Ops.resume : Ops.pause)}>{t(r.paused ? 'resume' : 'pause')}</button>
            {data.scalable && (r.sleeping ? <button onClick={() => apply(r.owner, Ops.wake)}>{t('wake')}</button> :
              <><button onClick={() => apply(r.owner, Ops.sleep)}>{t('sleep')}</button>
                <button onClick={() => apply(r.owner, Ops.restart)}>{t('restart')}</button></>)}
          </div>}
          {data.configurable && r.enabled && !r.change && !r.waking && <details>
            <summary>{t('settings')}</summary>
            <small>{t('asleepOnly')}</small>
            {r.cpu_limit && <p>{t('limits')} · {r.cpu_limit} m / {r.memory_limit} MiB</p>}
            {r.endpoint && <p>{t('endpoint')} · {r.endpoint}</p>}
            {r.sleeping && <>
              <form onSubmit={e => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void apply(r.owner, Ops.quota, undefined, { cpu: Number(f.get('cpu')), memory: Number(f.get('memory')) });
              }}>
                <label>{t('cpu')}<input name="cpu" type="number" min={500} max={16000} required
                  defaultValue={r.cpu_limit ?? (m?.cpuLimit ? Math.round(m.cpuLimit * 1000) : 2000)} /></label>
                <label>{t('ram')}<input name="memory" type="number" min={768} max={65536} required
                  defaultValue={r.memory_limit ?? (m?.memoryLimit ? Math.round(m.memoryLimit / 1048576) : 3072)} /></label>
                <button>{t('quota')}</button>
              </form>
              {!!data.endpoints.length && <form autoComplete="off" onSubmit={e => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                e.currentTarget.reset();
                void apply(r.owner, Ops.provider, undefined, { endpoint: f.get('endpoint'), key: f.get('key') });
              }}>
                <label>{t('endpoint')} <select name="endpoint" defaultValue={r.endpoint ?? ''}>
                  {data.endpoints.map(url => <option key={url}>{url}</option>)}
                </select></label>
                <label>{t('secret')}<input name="key" type="password" autoComplete="new-password" required maxLength={4096} /></label>
                <button>{t('provider')}</button>
                <button type="button" onClick={() => apply(r.owner, Ops.resetProvider)}>{t('resetProvider')}</button>
              </form>}
            </>}
          </details>}
          {m ? <>
            <div className="readings">
              <span>CPU {m.cpu?.toFixed(2) ?? '—'} / {m.cpuLimit ?? '—'}</span>
              <span>{t('memory')} {bytes(m.memory)} / {bytes(m.memoryLimit)}</span>
              <span>{t('disk')} {bytes(m.storage)} / {bytes(m.capacity)}</span>
              {m.workspace && <span>{t('workspace')} {bytes(m.workspace.used)} / {bytes(m.workspace.limit)}</span>}
              {m.history && <>
                <span>{t('snapshots')} {m.history.snapshots} / {m.history.blobs}</span>
                <span>{t('snapshotSize')} {bytes(m.history.stored)} / {bytes(m.history.original)}</span>
                <span>{t('archivedEvents')} {m.history.archived}</span>
              </>}
              {m.queue && <span>{t('queue')} {m.queue.active}/{m.queue.limit} · {t('queued')} {m.queue.queued}</span>}
              <span>MCP {m.mcp} · {t('scheduled')} {m.tasks} · {t('running')} {m.running}</span>
            </div>
            {r.enabled && !r.change && !r.waking && <form key={r.selected ?? ''} onSubmit={e => {
              e.preventDefault();
              void apply(r.owner, Ops.model, String(new FormData(e.currentTarget).get('model')));
            }}>
              <select name="model" aria-label={t('id')} defaultValue={r.selected ?? ''}>
                <option value="">{t('default')}</option>
                {m.models.map(model => <option key={model}>{model}</option>)}
              </select>
              <button>{t('model')}</button>
              {r.selected && r.selected !== m.model && <small>{t('pending')} · {r.selected}</small>}
            </form>}
            <b>{t('recent')}</b>
            {m.recent.map(run => <div key={run.id}>{date(run.started)} · {t(run.scheduled ? 'task' : 'chat')} · {run.status}
              {run.failure && ' · ' + run.failure} · <small>{run.id}</small>
              <DeliveryStatus run={run} task={!!run.scheduled} /></div>)}
            {!m.recent.length && <div>{t('empty')}</div>}
            {!!m.tools.length && <div><b>{t('tools')}</b>{m.tools.map((tool, i) =>
              <div key={i}>{date(tool.at)} · {tool.name}</div>)}</div>}
          </> : <div>{t('stop')}</div>}
        </details>;
      })}
      {!rows.length && <div>{t('empty')}</div>}
    </>}
    {data && tab === Tab.usage && <>
      <small>{t('policy')}</small>
      <table><thead><tr>{(['user','source','admitted','withdrawn','wait','input','output'] as const).map(k => <th key={k}>{t(k)}</th>)}</tr></thead>
        <tbody>{recent.flatMap(r => (r.metrics?.providers ?? []).map(item =>
          <tr key={r.owner + '/' + item.provider}><td>{r.owner}</td>
            <td>{data.providers.find(p => p.id === item.provider)?.name || item.provider || '—'}</td>
            <td>{item.admitted}</td><td>{item.cancelled}</td><td>{item.wait}</td>
            <td>{item.input}</td><td>{item.output}</td></tr>))}</tbody>
      </table>
      <table><thead><tr>{(['user','id','calls','input','output','cost'] as const).map(k => <th key={k}>{t(k)}</th>)}</tr></thead>
        <tbody>{recent.flatMap(r => (r.metrics?.usage ?? []).map(item =>
          <tr key={r.owner + '/' + item.model}><td>{r.owner}</td><td>{item.model}</td><td>{item.calls}</td>
            <td>{item.input}</td><td>{item.output}</td><td>{item.usd?.toFixed(6) ?? '—'}</td></tr>))}</tbody>
      </table>
      {!recent.some(r => r.metrics?.usage.length) && t('empty')}
    </>}
    {data && tab === Tab.audit && <>
      <small>{t('auditHint')}</small>
      <table><thead><tr>{(['when','who','what','target'] as const).map(k => <th key={k}>{t(k)}</th>)}</tr></thead>
        <tbody>{data.audit.filter(a => matches(a.actor + ' ' + a.target)).map((a, i) =>
          <tr key={i}><td>{new Date(a.at).toLocaleString()}</td><td>{a.actor}</td>
            <td>{Object.hasOwn(en, a.action) ? t(a.action as keyof typeof en) : a.action}</td><td>{a.target}</td></tr>)}</tbody>
      </table>
    </>}
  </fieldset>;
}
