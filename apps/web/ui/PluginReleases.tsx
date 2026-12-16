import { type ReactNode, useEffect, useState } from 'react';

import { Route } from '../contract';
import { activeManifest, type Audience, audienceLimit, type AudienceMember, defaultPolicy, historyLimit, inAudience, type Manifest, type Plugin, PluginAction as Action, PluginQuery, type Release, validManifest, validPolicy } from '../uiPlugins';
import { download } from './download';
import type { PluginState } from './useUiPlugins';

const en = {
  minimum: 'Minimum accounts', threshold: 'Failure rate (%)', auto: 'Automatically withdraw the trial',
  rule: 'Each account counts once. An error or a user report counts as a failure. Saving starts a new sample.',
  small: 'The current audience is smaller than the minimum. Alerts and automatic withdrawal cannot trigger yet.',
  policyError: 'Enter 2–10,000 accounts and 1–100% in whole numbers.',
  stage: 'Start rollout', audience: 'Adjust audience', promote: 'Release to everyone', withdraw: 'Withdraw rollout',
  percent: 'Rollout percentage', pin: 'Always include these accounts', filter: 'Find account or name',
  union: 'Matching accounts plus the percentage group. A higher percentage keeps the same group and adds more accounts.',
  percentOnly: 'By percentage', invalid: 'Select at least one active account. Remove inactive accounts before saving.',
  selected: 'In this group', matches: 'Eligible accounts', empty: 'No active accounts match this search.',
  overflow: 'Showing the first 50 matches. Narrow the search to see more.',
  stable: 'Stable', trial: 'In rollout', none: 'Unpublished', disabled: 'Disabled', mine: 'Your version',
  history: 'Version history', restore: 'Make stable', export: 'Export JSON', close: 'Cancel audience selection', retry: 'Retry',
  loadError: 'Cannot load this data. Refresh the plugin list and try again.',
  local: 'Local', legacy: 'Existing release · publication details unavailable', limit: 'Versions retained',
  inspect: 'Inspect manifest', changes: 'Changes from stable', same: 'Only the version differs',
  name: 'Name', widgets: 'Widgets', later: 'Highest version', preview: 'Preview rollout',
  versionDiff: 'Compare with stable', selectedVersion: 'Selected version', palette: 'Color', density: 'Spacing', width: 'Width', welcome: 'Welcome title',
  remove: 'Remove account', noMatch: 'No accounts selected. The rollout will not reach anyone.',
};
const zh: typeof en = {
  minimum: '最少上报账号数', threshold: '异常率阈值 (%)', auto: '达到阈值时自动撤回灰度版',
  rule: '每个账号只计一次。组件报错和用户反馈均计入异常，保存后重新统计。',
  small: '当前覆盖账号数少于最小样本数，暂时无法触发告警或回滚。',
  policyError: '账号数须为 2 至 10000 的整数，异常率须为 1 至 100 的整数。',
  stage: '开始灰度', audience: '调整范围', promote: '全量发布', withdraw: '撤回灰度',
  percent: '灰度比例', pin: '额外指定账号', filter: '搜索账号或姓名',
  union: '指定账号和按比例选中的账号合并去重。提高比例会保留原有分组，再加入更多账号。',
  percentOnly: '按比例入选', invalid: '请至少选择一个有效账号，并移除已停用的账号。',
  selected: '已入选', matches: '预计覆盖账号', empty: '没有符合条件的启用账号。',
  overflow: '仅显示前 50 项，请缩小搜索范围。',
  stable: '稳定版', trial: '灰度中', none: '未全量发布', disabled: '已停用', mine: '本账号生效版本',
  history: '版本历史', restore: '设为稳定版', export: '导出 JSON', close: '取消范围设置', retry: '重试',
  loadError: '加载失败，请刷新插件列表后重试。',
  local: '单机', legacy: '旧版记录 · 无原始发布信息', limit: '保留版本数',
  inspect: '查看清单', changes: '与稳定版的差异', same: '仅版本号不同',
  name: '名称', widgets: '组件', later: '最高版本', preview: '灰度发布',
  versionDiff: '对比稳定版', selectedVersion: '所选版本', palette: '配色', density: '间距', width: '内容宽度', welcome: '欢迎标题',
  remove: '移除指定账号', noMatch: '当前没有账号入选，请调整灰度范围。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

type Request = PluginState['request'];
export type Modify = (action: Action, manifest: Manifest, options?: {
  audience?: Audience; historical?: boolean;
}) => Promise<void>;

function useMetadata<T>(request: Request, url: string) {
  const [result, setResult] = useState<{ url: string; data?: T }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const signal = new AbortController();
    void request(url, { signal: AbortSignal.any([signal.signal, AbortSignal.timeout(12000)]) })
      .then(response => response.json()).then(data => {
        if (!signal.signal.aborted) setResult({ url, data });
      }).catch(() => { if (!signal.signal.aborted) setResult({ url }); });
    return () => signal.abort();
  }, [request, url, attempt]);
  const current = result?.url === url ? result : undefined;
  return { data: current?.data, fallback: !current ? <progress /> :
    <div role="alert">{t('loadError')} <button onClick={() => retry(n => n + 1)}>{t('retry')}</button></div> };
}

function AudienceForm({ manifest, request, change, existing, historical, cancel }: {
  manifest: Manifest; request: Request; change: Modify; existing?: Audience; historical?: boolean; cancel: () => void;
}) {
  const { data, fallback } = useMetadata<AudienceMember[]>(request, Route.uiPlugins + '?' + PluginQuery.audience + '=' + manifest.id);
  const [percent, setPercent] = useState(existing?.percent ?? 0);
  const [accounts, setAccounts] = useState(existing?.accounts ?? []);
  const [policy, configure] = useState(existing?.policy ?? defaultPolicy);
  const [query, search] = useState('');
  if (!data || !Array.isArray(data)) return fallback;
  const audience = { percent, accounts, policy };
  const members = data.filter(m => inAudience(m, audience));
  const filtered = data.filter(m => (m.owner + ' ' + (m.label ?? '')).toLowerCase().includes(query.toLowerCase().trim()));
  const invalid = accounts.filter(id => !data.some(m => m.owner === id));
  const issue = !validPolicy(policy) ? t('policyError') : invalid.length || (!accounts.length && !percent) ? t('invalid') : !members.length && t('noMatch');
  const action = existing ? Action.audience : Action.stage;
  function toggle(owner: string) {
    setAccounts(before => before.includes(owner) ? before.filter(id => id !== owner) : [...before, owner]);
  }
  return <div className="audience-form">
    <div className="release-head"><b>{manifest.id} · {manifest.version}</b>
      <strong>{t('matches')} {members.length} / {data.length}</strong></div>
    <label>{t('percent')} · {percent}%
      <input type="range" min={0} max={99} value={percent} onChange={e => setPercent(e.target.valueAsNumber)} />
    </label>
    <small>{t('union')}</small>
    <label>{t('pin')} · {accounts.length} / {audienceLimit}
      <input type="search" placeholder={t('filter')} value={query} onChange={e => search(e.target.value)} /></label>
    {accounts.length > 0 && <div className="pinned-accounts">{accounts.map(id => <button key={id}
      className={invalid.includes(id) ? 'unavailable' : ''} title={t('remove')} onClick={() => toggle(id)}>{id} ×</button>)}</div>}
    <div className="audience-list">
      {!filtered.length && <small>{t('empty')}</small>}
      {filtered.slice(0, 50).map(member => <label key={member.owner}>
        <input type="checkbox" checked={accounts.includes(member.owner)} onChange={() => toggle(member.owner)}
          disabled={accounts.length >= audienceLimit && !accounts.includes(member.owner)} />
        <span>{member.owner}{member.label && member.label !== member.owner && ' · ' + member.label}</span>
        {inAudience(member, audience) && <small>{t(member.bucket < percent ? 'percentOnly' : 'selected')}</small>}
      </label>)}
    </div>
    {filtered.length > 50 && <small>{t('overflow')}</small>}
    <div className="rollout-policy">
      <label>{t('minimum')}<input type="number" min={2} max={10000} value={policy.minimum || ''}
        onChange={e => configure({ ...policy, minimum: Number(e.target.value) })} /></label>
      <label>{t('threshold')}<input type="number" min={1} max={100} value={policy.failurePercent || ''}
        onChange={e => configure({ ...policy, failurePercent: Number(e.target.value) })} /></label>
      <label><input type="checkbox" checked={policy.autoRollback}
        onChange={e => configure({ ...policy, autoRollback: e.target.checked })} /> {t('auto')}</label>
      <small>{t('rule')}</small>
      {!issue && members.length < policy.minimum && <small>{t('small')}</small>}
    </div>
    {issue && <em>{issue}</em>}
    <div><button className="publish" disabled={!!issue} onClick={() => change(action, manifest, { audience, historical })}>
      {t(action)}</button><button onClick={cancel}>{t('close')}</button></div>
  </div>;
}

export function StageButton({ manifest, change, request, historical, disabled, children }: {
  children?: ReactNode;
  manifest: Manifest; change: Modify; request: Request; historical?: boolean; disabled?: boolean;
}) {
  const [open, toggle] = useState(false);
  return open && !disabled
    ? <AudienceForm key={manifest.id} manifest={manifest} request={request} change={change} historical={historical} cancel={() => toggle(false)} />
    : <>{children}<button disabled={disabled} onClick={() => toggle(true)}>{t('preview')}</button></>;
}

const appearanceFields = ['palette', 'width', 'density', 'welcome'] as const;

function VersionDiff({ stable, selected }: { stable: Manifest; selected: Manifest }) {
  const rows: [string, unknown, unknown][] = [
    [t('name'), stable.name, selected.name],
    ...appearanceFields.map((key): [string, unknown, unknown] =>
      [t(key), stable.appearance?.[key], selected.appearance?.[key]]),
  ];
  for (let i = 0; i < Math.max(stable.widgets?.length ?? 0, selected.widgets?.length ?? 0); i++) {
    rows.push([t('widgets') + ' ' + (i + 1), stable.widgets?.[i], selected.widgets?.[i]]);
  }
  const format = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '—';
  const diff = rows.filter(([, before, after]) => JSON.stringify(before) !== JSON.stringify(after));
  if (!diff.length) return <small>{t('same')}</small>;
  return <details className="version-diff">
    <summary>{t('versionDiff')} · {diff.map(([name]) => name).join(' / ')}</summary>
    <div><table>
      <thead><tr><th>{t('changes')}</th><th>{t('stable')} {stable.version}</th>
        <th>{t('selectedVersion')} {selected.version}</th></tr></thead>
      <tbody>{diff.map(([field, before, after]) => <tr key={field}>
        <th>{field}</th><td>{format(before)}</td><td>{format(after)}</td>
      </tr>)}</tbody>
    </table></div>
  </details>;
}

function History({ plugin, request, change, managed, revision }: {
  plugin: Plugin; request: Request; change: Modify; managed: boolean; revision: number;
}) {
  const { data, fallback } = useMetadata<{ revision: number; releases: Release[] }>(request,
    Route.uiPlugins + '?' + PluginQuery.history + '=' + plugin.manifest.id);
  if (!data || data.revision !== revision || !Array.isArray(data.releases) ||
    !data.releases.every(r => validManifest(r.manifest) && r.manifest.id === plugin.manifest.id)) return fallback;
  return <div className="release-history">
    <small>{t('limit')} · {data.releases.length} / {historyLimit}</small>
    {data.releases.map(({ manifest, actor, created }) => {
      const stable = !plugin.unpublished && manifest.version === plugin.manifest.version;
      const trial = plugin.rollout?.manifest.version === manifest.version;
      return <div className="release-row" key={manifest.version}>
        <div className="release-head"><b>{manifest.version} {stable ? t('stable') : trial ? t('trial') : ''}</b>
          <small>{created ? (actor ?? t('local')) + ' · ' + new Date(created).toLocaleString() : t('legacy')}</small></div>
        {!stable && !plugin.unpublished && <VersionDiff stable={plugin.manifest} selected={manifest} />}
        <details><summary>{t('inspect')}</summary><pre>{JSON.stringify(manifest, null, 2)}</pre></details>
        <button onClick={() => download(manifest.id + '-' + manifest.version + '.json',
          new Blob([JSON.stringify(manifest)], { type: 'application/json' }))}>{t('export')}</button>
        {!stable && !plugin.rollout && <>
          <button onClick={() => change(Action.restore, manifest)}>{t('restore')}</button>
          {managed && <StageButton historical manifest={manifest} request={request} change={change} />}
        </>}
      </div>;
    })}
  </div>;
}

export function ReleaseTools(props: {
  plugin: Plugin; request: Request; change: Modify; managed: boolean; revision: number;
}) {
  const { plugin, change, request } = props;
  const [show, toggle] = useState(false);
  const [editing, adjust] = useState(false);
  const trial = plugin.rollout;
  return <div className="release-tools">
    {trial && <div className="rollout-summary">
      <div className="release-head"><b>{t('trial')} · {trial.manifest.version}</b>
        <span>{trial.percent}% + {trial.accounts.length} {t('pin')}</span></div>
      <small>{t('mine')} · {activeManifest(plugin)?.version ?? t(plugin.enabled ? 'none' : 'disabled')}</small>
      {!editing && <div>
        <button onClick={() => adjust(true)}>{t('audience')}</button>
        <button className="publish" onClick={() => change(Action.promote, trial.manifest)}>{t('promote')}</button>
        <button onClick={() => change(Action.withdraw, trial.manifest)}>{t('withdraw')}</button>
      </div>}
      {editing && <AudienceForm manifest={trial.manifest} existing={trial} request={request} change={change} cancel={() => adjust(false)} />}
    </div>}
    <button aria-expanded={show} onClick={() => toggle(!show)}>{t('history')}</button>
    {plugin.latestVersion && <small>{t('later')} · {plugin.latestVersion}</small>}
    {show && <History {...props} />}
  </div>;
}
