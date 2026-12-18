import { useCallback, useEffect, useState } from 'react';

import { Media as M, type MediaAdmin,mediaCost, mediaKind, MediaProtocol as P, type MediaProvider } from '../../../src/shared/localWeb/media';

const empty = (endpoint = ''): MediaProvider => ({
  id: '', revision: 0, model: '', label: '', endpoint, micros: 0, enabled: true, reference: false,
  rollout: 100, seconds: 5, kind: M.Image, protocol: P.Images,
});
const protocols = {
  [P.Images]: 'OpenAI Images', [P.Video]: 'OpenAI Video (JSON)', [P.Sora]: 'Sora (multipart)',
  [P.Wan]: 'DashScope / Wan', [P.Seedance]: 'Volcengine / Seedance',
};

export default function MediaPanel({ request, zh }: { request: (url: string, init?: RequestInit) => Promise<Response>; zh: boolean }) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [overview, setOverview] = useState<MediaAdmin>();
  const [draft, setDraft] = useState(empty());
  const [key, setKey] = useState('');
  const [price, setPrice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(0);
  const load = useCallback(async (body?: object) => {
    setError(0);
    setBusy(true);
    try {
      if (body) {
        const saved = await request(M.Admin, { method: 'POST', body: JSON.stringify(body) });
        if (!saved.ok) throw saved.status;
      }
      const response = await request(M.Admin, { cache: 'no-store' });
      if (!response.ok) throw response.status;
      const next: MediaAdmin = await response.json();
      setOverview(next);
      setDraft(empty(next.endpoints[0]));
      setKey('');
      setPrice('');
    } catch (status) { setError(status instanceof Response ? status.status : Number(status) || 500); }
    finally { setBusy(false); }
  }, [request]);
  useEffect(() => { void load(); }, [load]);
  const edit = (profile?: MediaProvider) => {
    setDraft(profile || empty(overview?.endpoints[0]));
    setPrice(profile ? String(profile.micros / 1e6) : '');
    setKey('');
    setError(0);
  };
  const saved = overview?.providers.find(item => item.id === draft.id);
  return <section className="media-admin">
    <header><h2>{t('企业媒体生成中心','Enterprise media studio')}</h2>
      <button disabled={busy} onClick={() => void load()}>{t('刷新','Refresh')}</button></header>
    {error > 0 && <p role="alert">{error === 409 ? t('配置冲突、重名或有未结算的任务，请刷新后核对。',
      'Check for pending jobs, stale versions or duplicate names.') : t('请检查权限、参数与服务配置。','Check permissions, settings and input.')} ({error})</p>}
    {overview && !overview.configured && <p>{t('请在控制服务和调度服务配置','Configure both control and scheduler with')} PROVIDER_VAULT_KEY / MEDIA_PROVIDER_BASES</p>}
    <form onSubmit={event => {
      event.preventDefault();
      void load({ ...draft, action: M.Save, key, micros: Math.round(Number(price) * 1e6) });
    }}>
      <fieldset disabled={busy || !overview?.configured}>
        <legend>{draft.id ? t('编辑模型','Edit model') + ' · v' + draft.revision : t('发布模型','Publish model')}</legend>
        <label>{t('供应商名称','Provider')}
          <input value={draft.label} required maxLength={64} onChange={e => setDraft({ ...draft, label: e.target.value })}/></label>
        <label>{t('接入地址','Base URL')}
          <select value={draft.endpoint} required onChange={e => { setDraft({ ...draft, endpoint: e.target.value }); setKey(''); }}>
            {overview?.endpoints.map(url => <option key={url}>{url}</option>)}</select></label>
        <label>{t('适配协议','Protocol')}
          <select value={draft.protocol} onChange={e => {
            const protocol = e.target.value as P;
            setDraft({ ...draft, protocol, kind: mediaKind(protocol), seconds: draft.seconds || 5 });
          }}>{Object.values(P).map(value => <option key={value} value={value}>{protocols[value]}</option>)}</select></label>
        <label>{t('模型 ID','Model ID')}<input required value={draft.model} maxLength={128} onChange={e => setDraft({ ...draft, model: e.target.value })}/></label>
        <label>{t('密钥','API key')}<input type="password" autoComplete="new-password" required={!saved || saved.endpoint !== draft.endpoint}
          placeholder={saved?.endpoint === draft.endpoint ? t('留空沿用','Leave blank to keep') : ''} value={key} onChange={e => setKey(e.target.value)}/></label>
        <label>{t('每项固定单价（美元）','USD per output')}
          <input required type="number" min="0" max="1000" step="0.000001" value={price} onChange={e => setPrice(e.target.value)}/></label>
        <label>{t('灰度比例 (%)','Rollout (%)')}
          <input required type="number" min="0" max="100" value={draft.rollout} onChange={e => setDraft({ ...draft, rollout: Number(e.target.value) })}/></label>
        {draft.kind === M.Video && <label>{t('视频秒数','Video seconds')}
          <input required type="number" min="2" max="30" value={draft.seconds} onChange={e => setDraft({ ...draft, seconds: Number(e.target.value) })}/></label>}
        <label><input type="checkbox" checked={draft.reference} onChange={e => setDraft({ ...draft, reference: e.target.checked })}/>
          {t('支持参考图','Accept reference images')}</label>
        <div><button type="submit">{draft.id ? t('保存新版本','Save version') : t('发布','Publish')}</button>
          {!!draft.id && <button type="button" onClick={() => edit()}>{t('取消','Cancel')}</button>}</div>
      </fieldset>
    </form>
    {overview?.providers.map(item => <article key={item.id}>
      <div><strong>{item.label} · {item.model}</strong> · v{item.revision} · {item.rollout}% · {mediaCost(item.micros)}
        <small>{protocols[item.protocol]} · {item.endpoint} · {t('预算供应商 ID','Budget provider ID')} {item.id}</small></div>
      <div><button disabled={busy} onClick={() => edit(item)}>{t('编辑','Edit')}</button>
        <button disabled={busy} onClick={() => void load({ id: item.id, revision: item.revision, action: item.enabled ? M.Disable : M.Enable })}>
          {item.enabled ? t('禁用','Disable') : t('启用','Enable')}</button></div></article>)}
    {!!overview?.reviews.length && <h3>{t('待核账 · 请先核对供应商账单','Billing review · verify upstream charges first')}</h3>}
    {overview?.reviews.map(item => <article key={item.id}><div>{item.owner} · {item.model} · {mediaCost(item.micros)}
      <small>{new Date(item.created).toLocaleString()} · {item.id}</small></div>
      <div>{[true,false].map(charged => <button key={String(charged)} disabled={busy} onClick={() => {
        if (window.confirm(t('确定按此结果结算？','Confirm settlement?'))) void load({ action: M.Resolve, id: item.id, charged });
      }}>{charged ? t('确认扣费','Charge') : t('释放预算','Release')}</button>)}</div></article>)}
    <h3>{t('本月用量（UTC，费用含预留）','Usage this month (UTC, includes reservations)')}</h3>
    <table><thead><tr>{[t('部门','Team'),t('用户','User'),t('类型','Type'),t('提交','Submitted'),t('完成','Completed'),'USD'].map(s => <th key={s}>{s}</th>)}</tr></thead>
      <tbody>{overview?.totals.map(item => <tr key={JSON.stringify([item.team,item.owner,item.kind])}><td>{item.team || '—'}</td>
        <td>{item.owner}</td><td>{item.kind === M.Image ? t('图片','Image') : t('视频','Video')}</td><td>{item.count}</td>
        <td>{item.completed}</td><td>{mediaCost(item.micros)}</td></tr>)}</tbody></table>
  </section>;
}
