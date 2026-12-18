import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { ManagedWeb } from '../../shared/localWeb/managed';
import { activeMedia, Media as M, mediaCost, type MediaFeed, type MediaJob,type MediaKind, mediaUrl } from '../../shared/localWeb/media';

type Props = { owner: string; zh: boolean; close: () => void };

async function request(owner: string, path: string, body?: object) {
  const response = await fetch(path, { method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'x-lobster': '1', [ManagedWeb.Account]: owner },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw response.status;
  return response.json();
}
const fileData = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onerror = () => reject(400);
  reader.onload = () => resolve(String(reader.result));
  reader.readAsDataURL(file);
});

export default function MediaStudio({ owner, zh, close }: Props) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(0);
  const [kind, setKind] = useState<MediaKind>(M.Image);
  const [prompt, setPrompt] = useState('');
  const [reference, setReference] = useState<string>();
  const [selected, setSelected] = useState<string[]>([]);
  const [copies, setCopies] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(0);
  const [feed, setFeed] = useState<MediaFeed>();
  const [preview, setPreview] = useState<string>();
  const sequence = useRef({ id: 0 });
  const pending = useRef<string | undefined>(undefined);
  const models = feed?.models.filter(item => item.kind === kind) ?? [];
  const chosen = models.filter(item => selected.includes(item.id));
  const count = chosen.length * copies;
  const price = chosen.reduce((total, item) => total + item.micros * copies, 0);
  const canSubmit = !busy && !!prompt.trim() && count > 0 && count <= M.Batch &&
    (!reference || chosen.every(item => item.reference));

  const refresh = useCallback(async () => {
    const seq = ++sequence.current.id;
    try {
      const next: MediaFeed = await request(owner, M.Api + '?page=' + page);
      if (seq === sequence.current.id) {
        setFeed(next);
        setSelected(previous => previous.filter(id => next.models.some(item => item.id === id)));
      }
    } catch (status) { if (seq === sequence.current.id) setError(Number(status) || 500); }
  }, [owner, page]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const active = sequence.current;
    void refresh();
    return () => { active.id++; };
  }, [refresh]);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden && !busy) void refresh(); },
      feed?.jobs.some(item => activeMedia(item.status)) ? 3500 : 30000);
    return () => clearInterval(timer);
  }, [feed, refresh, busy]);
  const selection = selected.join(',');
  useEffect(() => { pending.current = undefined; }, [selection, copies, prompt, reference, kind]);

  async function act(action: string, job?: MediaJob) {
    if (busy) return;
    if (action === M.Cancel && job?.status !== M.Queued &&
      !window.confirm(t('停止跟踪后，供应商可能继续计费，费用将由管理员核对。继续吗？',
        'The provider may still bill this job. Stop tracking and send it for billing review?'))) return;
    if (action === M.Remove && !window.confirm(t('永久删除这项作品及提示词？', 'Permanently delete this result and prompt?'))) return;
    setBusy(true);
    setError(0);
    try {
      if (action === M.Create) {
        pending.current ??= crypto.randomUUID();
        await request(owner, M.Api, { action, prompt, reference, request: pending.current,
          models: chosen.flatMap(({ id, revision }) => Array.from({ length: copies }, () => ({ id, revision }))) });
        pending.current = undefined;
        setPage(0);
      } else await request(owner, M.Api, { action, id: job?.id, queuedOnly: job?.status === M.Queued });
    } catch (status) { setError(Number(status) || 500); }
    finally { await refresh(); setBusy(false); }
  }
  async function attach(source: File | string) {
    setBusy(true);
    setError(0);
    try {
      const file = typeof source === 'string' ? await (await fetch(source)).blob() : source;
      if (file.size > M.MaxSource || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw 413;
      setReference(await fileData(file));
    } catch (status) { setError(Number(status) || 400); }
    finally { setBusy(false); }
  }
  const states = {
    [M.Queued]: t('排队中', 'Queued'), [M.Sending]: t('提交中', 'Submitting'), [M.Running]: t('生成中', 'Processing'),
    [M.Failed]: t('生成失败，已释放预算', 'Failed · budget released'), [M.Cancelled]: t('已取消', 'Cancelled'),
    [M.Review]: t('费用待管理员核对', 'Awaiting billing review'), [M.Paused]: t('查询已暂停', 'Polling paused'),
    [M.Completed]: t('已完成', 'Complete'),
  };
  const errors: Record<number,string> = {
    400: t('输入格式不符合模型要求。', 'Check the input format.'),
    401: t('登录已失效，请刷新。', 'Please sign in again.'),
    402: t('预计费用超出预算。', 'Estimated cost exceeds budget.'),
    403: t('账号或模型暂不可用。', 'Account or model unavailable.'),
    409: t('配置或任务状态已变化，请核对后重试。', 'Check the latest model settings or task state.'),
    413: t('请选择不超过 6 MB 的 PNG、JPEG 或 WebP。', 'Choose a PNG, JPEG or WebP up to 6 MB.'),
    429: t('超出预算或并发上限。', 'Budget or concurrency limit reached.'),
  };
  const panel = 'rounded-xl border border-black/10 dark:border-white/15';
  const btn = 'rounded-lg px-3 py-1.5 text-sm hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40';
  const primary = 'rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-40';
  return createPortal(<dialog ref={dialog} onCancel={event => { event.preventDefault(); if (preview) setPreview(undefined); else close(); }}
    aria-label={t('企业媒体生成中心','Enterprise media studio')}
    className="m-auto h-[90vh] w-[94vw] max-w-[1320px] overflow-hidden rounded-2xl bg-white p-0 text-slate-800 shadow-2xl backdrop:bg-black/50 dark:bg-zinc-900 dark:text-zinc-100">
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between border-b border-black/10 px-6 py-4 dark:border-white/10">
        <h2 className="text-lg font-semibold">{t('企业媒体生成中心','Enterprise media studio')}</h2>
        <button className={btn} onClick={close}>{t('关闭','Close')} ×</button>
      </header>
      {error !== 0 && <button role="alert" className="bg-amber-100 p-2 text-sm text-amber-950" onClick={() => setError(0)}>
        {errors[error] ?? t('请求未确认，请先刷新任务列表。','Request unconfirmed. Refresh your jobs first.')} ×</button>}
      <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[340px_1fr]">
        <fieldset disabled={busy} className="flex min-h-0 flex-col gap-4 px-5 py-5 text-sm md:overflow-y-auto">
          <div className="flex rounded-xl bg-black/5 p-1 dark:bg-white/5">
            {[M.Image, M.Video].map(value => <button key={value} aria-pressed={kind === value}
              className={btn + ' flex-1 ' + (kind === value ? 'bg-white shadow-sm dark:bg-zinc-700' : '')}
              onClick={() => { setKind(value); setSelected([]); }}>
              {value === M.Image ? t('图片','Image') : t('视频','Video')}</button>)}
          </div>
          <label>{t('创意描述','Prompt')}
            <textarea className={panel + ' mt-2 w-full resize-y bg-transparent p-3'} rows={5} maxLength={M.MaxPrompt}
              placeholder={t('描述场景、光线和构图…','Describe a scene, lighting and composition…')}
              value={prompt} onChange={e => setPrompt(e.target.value)} />
          </label>
          {reference ? <div className="flex items-center justify-between"><img className="h-20 rounded-lg" src={reference} alt={t('参考图','Reference')}/>
            <button className={btn} onClick={() => setReference(undefined)}>{t('移除参考图','Remove reference')}</button></div> :
            <label className={panel + ' cursor-pointer border-dashed p-3 text-center'}>＋ {t('上传参考图 · 最大 6 MB','Reference image · up to 6 MB')}
              <input type="file" className="sr-only" accept="image/jpeg,image/png,image/webp" onChange={event => {
                const file = event.target.files?.[0];
                if (file) void attach(file);
                event.target.value = '';
              }} /></label>}
          <div className="space-y-2"><h3>{t('选择模型 · 可多选','Models · select one or more')}</h3>
            {models.map(item => <label key={item.id} className={panel + ' flex cursor-pointer gap-3 p-3'}>
              <input type="checkbox" checked={selected.includes(item.id)} onChange={e => setSelected(e.target.checked ?
                [...selected, item.id] : selected.filter(id => id !== item.id))} />
              <span className="min-w-0 flex-1 break-words">{item.label} · {item.model}
                <span className="block text-xs opacity-70">{mediaCost(item.micros)} {item.seconds ? ' · ' + item.seconds + 's' : ''}
                  {!item.reference && t(' · 仅文本',' · text only')}</span></span></label>)}
            {!models.length && feed && <p className="text-xs opacity-70">{t('暂无可用模型，请联系管理员发布。','Ask an administrator to publish a model.')}</p>}
          </div>
          <label className="flex justify-between">{t('每个模型的生成数量','Outputs per model')}
            <select className="bg-transparent" value={copies} onChange={e => setCopies(Number(e.target.value))}>
              {[1,2,3,4].map(n => <option key={n}>{n}</option>)}</select></label>
          {count > M.Batch && <p>{t('一次最多生成 4 项','Up to 4 outputs per batch')}</p>}
          {reference && chosen.some(item => !item.reference) && <p>{t('请取消仅支持文本的模型','Deselect text-only models')}</p>}
          <button disabled={!canSubmit} onClick={() => void act(M.Create)} className={primary}>
            {t('开始生成','Generate')} · {count} · {mediaCost(price)}</button>
        </fieldset>
        <section className="min-h-0 bg-slate-50 p-5 dark:bg-black/20 md:overflow-y-auto">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="font-semibold">{t('我的作品与任务','My gallery and jobs')}</h3>
            <button className={btn} onClick={() => void refresh()}>{t('刷新','Refresh')} ↻</button>
          </div>
          {feed?.jobs.length === 0 && <div className={panel + ' grid min-h-64 place-content-center border-dashed p-6 text-center'}>
            <p>{t('还没有作品','No outputs yet')}</p><p className="mt-2 text-sm opacity-60">
              {t('提交后可以关闭页面，服务器会继续生成。','You can close this page while the server works.')}</p></div>}
          <div className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {feed?.jobs.map(job => {
              const url = mediaUrl(owner, job.id);
              const done = job.status === M.Completed;
              return <article key={job.id} className={panel + ' overflow-hidden bg-white dark:bg-zinc-900'}>
                <div className="grid aspect-video place-items-center bg-black/5 dark:bg-white/5">
                  {done ? job.kind === M.Image ? <button className="h-full min-h-0 w-full" onClick={() => setPreview(url)}>
                    <img alt={job.prompt} loading="lazy" className="aspect-video w-full object-contain" src={url}/></button> :
                    <video controls preload="metadata" className="aspect-video w-full" src={url}/> :
                    <div className="text-center text-sm">{states[job.status]}
                      {activeMedia(job.status) && <progress className="mt-3 block h-1.5 accent-teal-700" value={job.progress || undefined} max={100}/>}</div>}
                </div>
                <div className="space-y-2 p-3">
                  <p className="truncate text-xs opacity-70" title={job.id}>{job.model} · {mediaCost(job.charged === false ? 0 : job.micros)}</p>
                  <p className="line-clamp-3 break-words text-sm" title={job.prompt}>{job.prompt}</p>
                  <time className="text-xs opacity-60">{new Date(job.created).toLocaleString()}</time>
                  <div className="flex flex-wrap">
                    <button className={btn} onClick={() => setPrompt(job.prompt)}>{t('复用描述','Reuse prompt')}</button>
                    {done && <a className={btn} href={mediaUrl(owner,job.id,true)} download>{t('下载','Download')}</a>}
                    {done && job.kind === M.Image && <button disabled={busy || (job.bytes || 0) > M.MaxSource}
                      className={btn} onClick={() => void attach(url)}>{t('用作参考','Use as reference')}</button>}
                    {job.status === M.Paused && <button disabled={busy} className={btn} onClick={() => void act(M.Resume,job)}>{t('恢复','Resume')}</button>}
                    {activeMedia(job.status) || job.status === M.Paused ?
                      <button className={btn} disabled={busy} onClick={() => void act(M.Cancel,job)}>{t('取消','Cancel')}</button> :
                      job.status !== M.Review && <button className={btn} disabled={busy} onClick={() => void act(M.Remove,job)}>{t('删除','Delete')}</button>}
                  </div>
                </div>
              </article>;
            })}
          </div>
          {(!!page || feed?.more) && <nav className="mt-4 flex justify-center gap-2">
            <button className={btn} disabled={!page} onClick={() => setPage(page-1)}>{t('上一页','Previous')}</button>
            <button className={btn} disabled={!feed?.more} onClick={() => setPage(page+1)}>{t('下一页','Next')}</button></nav>}
        </section>
      </div>
    </div>
    {preview && <button aria-label={t('关闭预览','Close preview')} onClick={() => setPreview(undefined)}
      className="absolute inset-0 grid h-full w-full place-items-center bg-black/90">
      <img src={preview} className="max-h-[85vh] max-w-full" alt={t('作品预览','Preview')}/></button>}
  </dialog>, document.body);
}
