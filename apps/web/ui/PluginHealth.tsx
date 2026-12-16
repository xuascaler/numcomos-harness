import { useEffect, useState } from 'react';

import { Route } from '../contract';
import { type PluginHealth, Signal, type Trial, type TrialMetrics } from '../uiPlugins';
import type { PluginState } from './useUiPlugins';

const en = {
  configured: 'Webhook configured',
  title: 'Rollout health', reported: 'Reporting', applied: 'Applied', used: 'Interacted', failed: 'Affected', issues: 'User reports',
  info: 'Distinct accounts in this batch. Errors and user reports are counted together once per account.',
  alert: 'Alert only', auto: 'Auto rollback', error: 'Cannot refresh rollout health. Retrying…',
  feedback: 'Report a problem', done: 'Reported', retry: 'Retry report', failedSend: 'Could not report. Refresh and try again.',
  confirm: 'Report an issue with this trial version? Your report counts toward the rollback threshold.',
  rolled: 'Trial withdrawn automatically', warning: 'Rollout threshold reached', local: 'In-app only',
  sent: 'Webhook delivered', pending: 'Webhook pending', atLeast: 'Min. accounts', threshold: 'Failure threshold',
};
const zh: typeof en = {
  configured: '已配置 Webhook',
  title: '灰度效果', reported: '已上报', applied: '已应用', used: '已交互', failed: '异常账号', issues: '用户反馈',
  info: '按本批次账号去重。组件报错与用户反馈合并计算，每个账号最多计一次异常。',
  alert: '仅告警', auto: '自动回滚', error: '灰度数据刷新失败，正在重试。',
  feedback: '反馈异常', done: '已反馈', retry: '重新反馈', failedSend: '反馈失败，请刷新后重试。',
  confirm: '确认此灰度版本存在异常？反馈会计入自动回滚的异常率。',
  rolled: '已自动撤回灰度版', warning: '灰度异常率达到阈值', local: '仅站内告警',
  sent: 'Webhook 已送达', pending: 'Webhook 待发送', atLeast: '最少上报账号数', threshold: '异常率阈值',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const rate = (r: TrialMetrics) => r.reported ? (100 * r.failed / r.reported).toFixed(1) + '%' : '—';

export function Feedback({ trial, report }: { trial: Trial; report: PluginState['report'] }) {
  const [done, finish] = useState<boolean>();
  const [busy, sending] = useState(false);
  return <div>
    <small>{trial.version}</small>
    <button disabled={busy || done} onClick={async () => {
      if (!confirm(trial.id + ' ' + trial.version + '\n' + t('confirm'))) return;
      sending(true);
      finish(await report(trial.id, Signal.issue));
      sending(false);
    }}>{t(done ? 'done' : done === false ? 'retry' : 'feedback')}</button>
    {done === false && <em role="alert">{t('failedSend')}</em>}
  </div>;
}

export function HealthPanel({ request, revision }: { request: PluginState['request']; revision: number }) {
  const [stats, show] = useState<PluginHealth>();
  const [error, warn] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (!document.hidden) {
        try {
          const response = await request(Route.pluginHealth, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          });
          const data: PluginHealth = await response.json();
          if (controller.signal.aborted) return;
          show(data);
          warn(false);
        } catch {
          if (controller.signal.aborted) return;
          warn(true);
        }
      }
      timer = setTimeout(check, 5000);
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request, revision]);
  if (!stats?.current.length && !stats?.alerts.length && !error) return null;
  return <section className="plugin-health">
    <div className="release-head"><b>{t('title')}</b>
      {stats && <small>{t(stats.webhook ? 'configured' : 'local')}</small>}</div>
    {error && <em role="alert">{t('error')}</em>}
    {stats?.current.map(r => <div key={r.id}>
      <div className="release-head"><b>{r.id} · {r.version} #{r.batch}</b>
        <strong>{t(r.policy.autoRollback ? 'auto' : 'alert')} · {rate(r)}</strong></div>
      <div className="plugin-counts">{(['reported', 'applied', 'used', 'failed', 'issues'] as const).map(key =>
        <span key={key}>{t(key)} <b>{r[key]}</b></span>)}</div>
      <small>{t('atLeast')} {r.policy.minimum} · {t('threshold')} {r.policy.failurePercent}%</small>
    </div>)}
    {!!stats?.current.length && <small>{t('info')}</small>}
    {stats?.alerts.map(a => <div className="plugin-alert" key={a.id + ':' + a.batch}>
      <b>{t(a.rolledBack ? 'rolled' : 'warning')}</b> · {a.id} {a.version} #{a.batch} · {a.failed}/{a.reported} ({rate(a)})<br />
      <small>{new Date(a.at).toLocaleString()} · {t(a.delivered ? 'sent' : a.queued ? 'pending' : 'local')}</small>
    </div>)}
  </section>;
}
