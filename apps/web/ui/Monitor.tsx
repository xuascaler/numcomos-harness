import { type MonitorSummary, Pressure, Severity } from '../contract';

const en = {
  warning:'Budget warning', critical:'Critical', clear:'No active budget or backlog alerts',
  title:'Current alerts', sample:'Last sample', pending:'Unacknowledged notifications', config:'Alert thresholds',
  enterprise:'Enterprise', team:'Department', user:'Account', provider:'Provider',
  dayTokens:'Daily tokens', monthTokens:'Monthly tokens', dayUsd:'Daily USD', monthUsd:'Monthly USD',
  modelQueue:'Queued model turns', queuedStarts:'Queued starts', overdue:'Overdue accounts', lag:'Oldest delay (s)',
  budget:'Token and USD budgets', usage:'Current', threshold:'Threshold', on:'Enabled', off:'Disabled',
  unavailable:'Upgrade the control service to view alerts.', queue:'Backlog', period:'UTC period',
  help:'Applies to the whole deployment. Configure thresholds on all control and scheduler replicas.',
};
const zh: typeof en = {
  warning:'预算预警', critical:'严重', clear:'当前没有预算或积压告警',
  title:'当前告警', sample:'最近采样', pending:'未确认的通知', config:'告警阈值',
  enterprise:'全企业', team:'部门', user:'账号', provider:'供应商',
  dayTokens:'每日 Token', monthTokens:'每月 Token', dayUsd:'每日美元', monthUsd:'每月美元',
  modelQueue:'模型排队数', queuedStarts:'等待启动数', overdue:'超期账号数', lag:'最久延迟（秒）',
  budget:'Token 和费用预算', usage:'当前值', threshold:'告警阈值', on:'已启用', off:'未启用',
  unavailable:'升级控制服务后可查看告警。', queue:'任务积压', period:'UTC 周期',
  help:'覆盖整个部署。请在所有控制服务和调度器副本上统一配置阈值。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const amount = (value: number) => value.toLocaleString(undefined,{maximumFractionDigits:6});

export function Monitor({ sample, webhook }: { sample?: MonitorSummary; webhook: boolean }) {
  if (!sample) return <p>{t('unavailable')}</p>;
  const { alerts,limits } = sample;
  const severe = alerts.filter(a => a.severity === Severity.critical).length;
  return <section className="monitor">
    <div className="bar"><b>{t('title')}</b><small>{t('sample')} · {new Date(sample.at).toLocaleString()}</small></div>
    <div className="cards">
      <div><small>{t('critical')}</small><div>{severe}</div></div>
      <div><small>{t('warning')}</small><div>{alerts.length - severe}</div></div>
      <div><small>{t('pending')}</small><div>{sample.pending}</div></div>
      <div><small>Prometheus</small><div>{t(sample.enabled ? 'on' : 'off')}</div></div>
      <div><small>Webhook</small><div>{t(webhook ? 'on' : 'off')}</div></div>
    </div>
    {!alerts.length && <p>{t('clear')}</p>}
    {[...alerts].sort((a,b) => Number(b.severity === Severity.critical) - Number(a.severity === Severity.critical))
      .map(alert => <article key={alert.id} className={alert.severity}>
        <b>{t(alert.severity)}</b>
        <div><strong>{alert.scope ? t(alert.scope) : t('queue')} {alert.name} · {t(alert.field)}</strong>
          <small>{alert.period && t('period') + ' ' + alert.period + ' · '}<code title={alert.id}>#{alert.id.slice(0,12)}</code></small>
        </div>
        <div>{t('usage')} · {amount(alert.value)} {alert.limit && '/ ' + amount(alert.limit)}
          <small>{t('threshold')} · {amount(alert.threshold)}</small></div>
      </article>)}
    <h3>{t('config')}</h3>
    <div className="readings">
      <span>{t('budget')} · {limits.budgetPercent}%</span>
      {Object.values(Pressure).map(field => <span key={field}>{t(field)} · {limits[field]}</span>)}
    </div>
    <small>{t('help')}</small>
  </section>;
}
