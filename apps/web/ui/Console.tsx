import { useRef, useState } from 'react';

import { Route, State, type Task } from '../contract';
import { requestKey, runLabel, RunMonitor } from './RunMonitor';

const en = {
  execute: 'Run now', runs: 'Run history', back: 'Back to server',
  panel: 'Server', files: 'Workspace', tasks: 'Scheduled tasks', save: 'Save', remove: 'Delete',
  name: 'File name', content: 'UTF-8 text', schedule: 'Cron (5 fields)', prompt: 'Task instructions',
  zone: 'Time zone', add: 'Schedule', refresh: 'Refresh', close: 'Close', confirm: 'Delete this item?',
  waiting: 'Waiting', running: 'Running', failed: 'Failed', done: 'Completed', error: 'Operation failed',
  next: 'Next run', result: 'View result', empty: 'None', new: 'New file', overwrite: 'Replace this file?',
};
const zh: typeof en = {
  execute: '立即执行', runs: '执行记录', back: '返回服务器面板',
  panel: '服务器', files: '工作区', tasks: '定时任务', save: '保存', remove: '删除',
  name: '文件名', content: 'UTF-8 文本', schedule: 'Cron（五段）', prompt: '任务指令',
  zone: '时区', add: '创建任务', refresh: '刷新', close: '关闭', confirm: '确认删除？',
  waiting: '等待执行', running: '执行中', failed: '执行失败', done: '已完成', error: '操作失败',
  next: '下次执行', result: '查看结果', empty: '暂无', new: '新建文件', overwrite: '覆盖已有文件？',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

export function Console({ request, view, disabled }: {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  view: (id: string) => void;
  disabled: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [history, inspect] = useState<string>();
  const manualKey = useRef(new Map<string, string>());
  const [files, list] = useState<string[]>([]);
  const [tasks, schedule] = useState<Task[]>([]);
  const [servers, sync] = useState<string[]>([]);
  const [name, select] = useState('');
  const [content, edit] = useState('');
  const [prompt, change] = useState('');
  const [cron, setCron] = useState('0 9 * * *');
  const [zone, setZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [error, warn] = useState(false);
  const [busy, wait] = useState(false);
  async function refresh() {
    const info = await (await request(Route.agent)).json();
    sync(info.mcp.filter((s: { enabled: boolean }) => s.enabled)
      .map((s: { name: string; transport: string }) => s.name + ' · ' + s.transport));
    list(await (await request(Route.files)).json());
    schedule(await (await request(Route.tasks)).json());
  }
  async function run(fn: () => Promise<void>) {
    warn(false);
    wait(true);
    try { await fn(); } catch { warn(true); } finally { wait(false); }
  }
  function reset() { select(''); edit(''); }
  function remove(path: string, value: object) {
    if (confirm(t('confirm'))) void run(async () => {
      await request(path, { method: 'DELETE', body: JSON.stringify(value) });
      if (path === Route.files) reset();
      await refresh();
    });
  }
  return <>
    <button disabled={disabled} onClick={() => { ref.current?.showModal(); void run(refresh); }}>DSH · {t('panel')}</button>
    <dialog ref={ref} onClose={() => inspect(undefined)}>
      <button onClick={() => ref.current?.close()}>{t('close')}</button>
      <button onClick={() => {
        inspect(history === undefined ? '' : undefined);
        if (history !== undefined) void run(refresh);
      }}>{t(history === undefined ? 'runs' : 'back')}</button>
      {history !== undefined ? <RunMonitor key={history} request={request} taskId={history}
        clear={() => inspect('')} changed={refresh}
        view={id => { ref.current?.close(); view(id); }} /> : <>
      <button disabled={busy} onClick={() => run(refresh)}>{t('refresh')}</button>
      {error && <em role="alert">{t('error')}</em>}
      <fieldset disabled={busy}>
        <h3>MCP</h3>{servers.join(', ') || t('empty')}
        <h3>{t('files')}</h3>
        <button onClick={reset}>＋ {t('new')}</button>
        {files.map(file => <button key={file} onClick={() => run(async () => {
          const data = await (await request(Route.files + '?name=' + encodeURIComponent(file))).json();
          select(file);
          edit(data.content);
        })}>{file}</button>)}
        <input placeholder={t('name')} value={name} onChange={e => select(e.target.value)} />
        <textarea rows={6} placeholder={t('content')} value={content} onChange={e => edit(e.target.value)} />
        <button disabled={!name} onClick={() => run(async () => {
          if (files.includes(name) && !confirm(t('overwrite'))) return;
          await request(Route.files, { method: 'POST', body: JSON.stringify({ name, content }) });
          await refresh();
        })}>{t('save')}</button>
        <button disabled={!files.includes(name)} onClick={() => remove(Route.files, { name })}>{t('remove')}</button>
        <h3>{t('tasks')}</h3>
        <label>{t('schedule')}<input value={cron} onChange={e => setCron(e.target.value)} /></label>
        <label>{t('zone')}<input value={zone} onChange={e => setZone(e.target.value)} /></label>
        <textarea placeholder={t('prompt')} value={prompt} onChange={e => change(e.target.value)} />
        <button disabled={!prompt.trim()} onClick={() => run(async () => {
          await request(Route.tasks, { method: 'POST', body: JSON.stringify({ schedule: cron, zone, prompt }) });
          change('');
          await refresh();
        })}>{t('add')}</button>
        {tasks.map(task => <article key={task.id}>
          <b>{task.prompt}</b>
          <div>{task.schedule} · {task.zone} · {runLabel(task.status)}</div>
          <div>{t('next')} {new Date(task.due).toLocaleString()}</div>
          {task.result && <button onClick={() => { ref.current?.close(); view(task.result!); }}>{t('result')}</button>}
          <button onClick={() => inspect(task.id)}>{t('runs')}</button>
          <button disabled={task.status === State.running || task.status === State.review} onClick={() => run(async () => {
            const key = manualKey.current.get(task.id) ?? requestKey();
            manualKey.current.set(task.id, key);
            await request(Route.tasks + '/' + task.id + '/runs', {
              method: 'POST', headers: { 'Idempotency-Key': key },
            });
            manualKey.current.delete(task.id);
            inspect(task.id);
          })}>{t('execute')}</button>
          <button onClick={() => remove(Route.tasks, { id: task.id })}>{t('remove')}</button>
        </article>)}
      </fieldset>
      </>}
    </dialog>
  </>;
}
