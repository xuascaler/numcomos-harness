import { useEffect, useState } from 'react';

import { type Bill, BudgetField, type BudgetRule, matchesRule, type Resources, Route, Scope } from '../contract';
import { download } from './download';
import { useVisibleRevision } from './visibility';

const en = {
  enterprise: 'Enterprise', team: 'Department', user: 'Account', provider: 'Provider',
  title: 'Shared model budgets', rule: 'New rule', name: 'Name or exact ID', members: 'Account IDs, comma separated',
  scope: 'Scope', dayTokens: 'Daily tokens', monthTokens: 'Monthly tokens', dayUsd: 'Daily USD', monthUsd: 'Monthly USD',
  parallel: 'Concurrent calls', current: 'Current usage', warning: 'Usage reached', save: 'Save rule', cancel: 'Cancel',
  edit: 'Edit', remove: 'Remove', confirm: 'Apply these limits to new model requests?', empty: 'No shared limits configured.',
  help: 'All matching rules apply. Blank limits are unlimited. Each account may belong to one department. USD limits require pricing.',
  error: 'Cannot load or save. Check the values and refresh if another administrator made changes.', loading: 'Loading…',
  export: 'Export CSV', bill: 'Daily charges · UTC', day: 'Date', owner: 'Account', model: 'Model', input: 'Input', output: 'Output',
  usd: 'USD', calls: 'Calls', estimated: 'Estimated', failures: 'Failures', unpriced: 'Unpriced',
  note: 'Outstanding requests and missing receipts use reservations. Unpriced calls are excluded from USD totals.',
  none: 'No activity for this month.', refresh: 'Refresh', more: 'Next', back: 'Previous', price: 'Estimated charge (USD)',
  updated: 'Policy saved', stale: 'Policy changed. Reopen the rule before saving.',
};
const zh: typeof en = {
  enterprise: '全企业', team: '部门', user: '用户', provider: '供应商',
  title: '共享模型预算', rule: '新增规则', name: '名称或完整标识', members: '成员账号，英文逗号分隔',
  scope: '适用范围', dayTokens: '每日 Token', monthTokens: '每月 Token', dayUsd: '每日美元', monthUsd: '每月美元',
  parallel: '并发请求数', current: '当前用量', warning: '用量已达', save: '保存规则', cancel: '取消',
  edit: '编辑', remove: '移除', confirm: '确认对新的模型请求应用此配置？', empty: '尚未设置共享额度。',
  help: '所有匹配的规则同时生效。留空表示不限额。每个账号最多加入一个部门。启用美元限额前需要配置模型单价。',
  error: '读取或保存失败，请检查输入。若其他管理员已修改配置，请刷新后重试。', loading: '加载中…',
  export: '导出 CSV', bill: '每日账单 · UTC', day: '日期', owner: '账号', model: '模型', input: '输入', output: '输出',
  usd: '美元', calls: '调用', estimated: '估算', failures: '失败', unpriced: '无单价',
  note: '进行中及缺少回执的请求按预留量估算。未配置单价的调用不计入美元合计。',
  none: '所选月份暂无调用记录。', refresh: '刷新', more: '下一页', back: '上一页', price: '估算费用（美元）',
  updated: '预算规则已保存', stale: '规则已更新，请重新打开规则再保存。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const fields = Object.values(BudgetField);
const columns: (keyof Bill)[] = ['day','owner','team','provider','model','calls','input','output','usd','estimated','failures','unpriced'];
const money = (n: number) => Number(n.toFixed(6)).toString();
const format = (row: Bill, key: keyof Bill) => key === 'usd' ? money(row.usd) : String(row[key]);
const total = (rows: Bill[], key: 'input' | 'output' | 'usd' | 'calls') => rows.reduce((sum,r) => sum+r[key],0);
function exportBills(month: string, bills: Bill[]) {
  const rows = [columns.map(key => t(key)), ...bills.map(row => columns.map(key => format(row,key)))];
  const cell = (value: string) => '"' + (/^\s*[=+@-]/.test(value) ? "'" : '') + value.replaceAll('"','""') + '"';
  download('usage-' + month + '.csv', new Blob(['\ufeff' + rows.map(row => row.map(cell).join(',')).join('\r\n')],
    { type: 'text/csv;charset=utf-8' }));
}

function Usage({ rule, current, percent }: { rule: BudgetRule; current: Resources; percent: number }) {
  const all = current.bills.filter(r => matchesRule(rule,r));
  const today = all.filter(r => r.day === current.today);
  const counts = {
    parallel: current.active.filter(r => matchesRule(rule,r)).length,
    dayTokens: total(today,'input') + total(today,'output'), monthTokens: total(all,'input') + total(all,'output'),
    dayUsd: total(today,'usd'), monthUsd: total(all,'usd'),
  };
  return <div className="readings">{fields.map(field => {
    const limit = rule[field];
    if (!limit) return null;
    return <span key={field}>{t(field)} · {money(counts[field])} / {limit}
      {counts[field] * 100 >= limit * percent && <em role="status"> · {t('warning')} {percent}%</em>}</span>;
  })}</div>;
}

type Edit = { revision: number; index: number; rule: BudgetRule };
export function ResourceCenter({ request, filter, revision, percent = 80 }: {
  percent?: number;
  request: (url: string, init?: RequestInit) => Promise<Response>; filter: string; revision: number;
}) {
  const [data, show] = useState<Resources>();
  const [month, choose] = useState('');
  const [history, showHistory] = useState<{ month: string; bills: Bill[] }>();
  const [page, select] = useState(0);
  const [draft, edit] = useState<Edit>();
  const [busy, wait] = useState(false);
  const [message, report] = useState('');
  const [reload, refresh] = useState(0);
  const visible = useVisibleRevision();
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async (url: string): Promise<Resources> =>
      (await request(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })).json();
    async function load() {
      try {
        const current = await read(Route.resources);
        const older = month && month !== current.today.slice(0,7) ? await read(Route.resources + '?month=' + month) : undefined;
        if (controller.signal.aborted) return;
        show(current);
        showHistory(older ? { month, bills: older.bills } : undefined);
      } catch { if (!controller.signal.aborted) report(t('error')); }
      if (!controller.signal.aborted) timer = setTimeout(load,30000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request, month, reload, visible, revision]);
  useEffect(() => select(0), [month, filter]);
  async function save(rules: BudgetRule[]) {
    if (!data || !confirm(t('confirm'))) return;
    wait(true);
    try {
      await request(Route.resources, { method: 'POST', body: JSON.stringify({ revision: data.revision, rules }),
        signal: AbortSignal.timeout(15000) });
      edit(undefined); report(t('updated'));
    } catch { report(t('error')); }
    finally { refresh(n => n+1); wait(false); }
  }
  if (!data) return <p>{message || t('loading')}</p>;
  const selected = month || data.today.slice(0,7);
  const source = selected === data.today.slice(0,7) ? data.bills : history?.month === selected ? history.bills : [];
  const bills = source.filter(row => row.owner.toLowerCase().includes(filter.trim().toLowerCase()));
  const stale = draft && draft.revision !== data.revision;
  const position = Math.min(page, Math.max(0, Math.ceil(bills.length/30)-1));
  return <fieldset className="providers resource-center" disabled={busy}>
    <div className="bar"><b>{t('title')}</b><button disabled={!!draft} onClick={() =>
      edit({ index:-1, revision:data.revision, rule:{ scope:Scope.enterprise, name:'' } })}>{t('rule')}</button></div>
    <small>{t('help')}</small>
    <output className={message === t('updated') ? 'saved' : undefined}>{message}</output>
    {draft && <form key={draft.index} onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const rule: BudgetRule = { scope: draft.rule.scope, name: String(form.get('name') ?? '').trim() };
      if (rule.scope === Scope.team) rule.members = String(form.get('members')).split(',').map(s => s.trim()).filter(Boolean);
      for (const field of fields) if (form.get(field)) rule[field] = Number(form.get(field));
      const next = data.rules.slice();
      if (draft.index < 0) next.push(rule); else next[draft.index] = rule;
      void save(next);
    }}>
      <label>{t('scope')}<select value={draft.rule.scope} onChange={e => edit({ ...draft,
        rule: { ...draft.rule, scope:e.target.value as Scope } })}>
        {Object.values(Scope).map(s => <option key={s} value={s}>{t(s)}</option>)}</select></label>
      {draft.rule.scope !== Scope.enterprise && <label>{t('name')}<input name="name" required maxLength={256} defaultValue={draft.rule.name} /></label>}
      {draft.rule.scope === Scope.team && <label>{t('members')}<input required name="members" defaultValue={draft.rule.members?.join(',')} /></label>}
      {fields.map(k => <label key={k}>{t(k)}<input name={k} type="number" defaultValue={draft.rule[k]}
        min={k.endsWith('Usd') ? 0.000001 : 1} step={k.endsWith('Usd') ? 0.000001 : 1} /></label>)}
      {stale && <em>{t('stale')}</em>}
      <button disabled={!!stale}>{t('save')}</button><button type="button" onClick={() => edit(undefined)}>{t('cancel')}</button>
    </form>}
    {!data.rules.length && <p>{t('empty')}</p>}
    {data.rules.map((rule,index) => <section key={index}>
      <div className="bar"><b>{t(rule.scope)} {rule.name}</b><small>{rule.members?.join(', ')}</small>
        <button disabled={!!draft} onClick={() => edit({ revision:data.revision, rule, index })}>{t('edit')}</button>
        <button disabled={!!draft} onClick={() => save(data.rules.filter((_,i) => i !== index))}>{t('remove')}</button>
      </div>
      <Usage rule={rule} current={data} percent={percent} />
    </section>)}
    <div className="bar"><b>{t('bill')}</b><input type="month" value={selected} max={data.today.slice(0,7)} aria-label={t('bill')}
      onChange={e => choose(e.target.value)} />
      <button disabled={!bills.length} onClick={() => exportBills(selected,bills)}>{t('export')}</button>
    </div>
    <small>{t('note')}</small>
    <div className="cards">{(['calls','input','output','usd'] as const).map(key => <div key={key}>
      <small>{t(key === 'usd' ? 'price' : key)}</small><div>{money(total(bills,key))}</div></div>)}</div>
    {!bills.length ? <p>{t('none')}</p> : <div className="bill-table">
      <table><thead><tr>{columns.map(k => <th key={k}>{t(k)}</th>)}</tr></thead>
        <tbody>{bills.slice(position*30,position*30+30).map((row,i) => <tr key={i}>
          {columns.map(k => <td key={k}>{format(row,k)}</td>)}</tr>)}</tbody></table></div>}
    {bills.length>30 && <div className="bar"><button disabled={!position} onClick={() => select(position-1)}>{t('back')}</button>
      {position+1} / {Math.ceil(bills.length/30)}
      <button disabled={(position+1)*30 >= bills.length} onClick={() => select(position+1)}>{t('more')}</button></div>}
  </fieldset>;
}
