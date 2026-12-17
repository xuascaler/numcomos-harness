import { Maximize2, Minimize2, X } from 'lucide-react';
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';

import { Route, State, type Task } from '../contract';
import { Tab } from '../uiPlugins';
import { DeliveryStatus } from './DeliveryStatus';
import { Extensions } from './Extensions';
import { Files } from './Files';
import { requestKey } from './operationId';
import { runLabel, RunMonitor } from './RunMonitor';

const en = {
  extensions: 'Extensions', expand: 'Expand', shrink: 'Restore',
  execute: 'Run now', runs: 'Run history', back: 'Back to server',
  panel: 'Server', files: 'Workspace', tasks: 'Scheduled tasks', save: 'Save', remove: 'Delete',
  name: 'File name', content: 'UTF-8 text', schedule: 'Cron (5 fields)', prompt: 'Task instructions',
  limits: 'Priority and limits', priority: 'Priority (0–2)', seconds: 'Timeout (1–180 s)', tokens: 'Token limit', usd: 'Budget (USD)',
  readOnly: 'Independent read-only task (no writes or MCP)',
  expected: 'Required text file path (optional)', verified: 'Last verified result',
  zone: 'Time zone', add: 'Schedule', refresh: 'Refresh', close: 'Close', confirm: 'Delete this item?',
  waiting: 'Waiting', running: 'Running', failed: 'Failed', done: 'Completed', error: 'Operation failed',
  next: 'Next run', result: 'View result', empty: 'None', new: 'New file', overwrite: 'Replace this file?',
};
const zh: typeof en = {
  extensions: '扩展', expand: '展开', shrink: '还原',
  execute: '立即执行', runs: '执行记录', back: '返回服务器面板',
  panel: '服务器', files: '工作区', tasks: '定时任务', save: '保存', remove: '删除',
  name: '文件名', content: 'UTF-8 文本', schedule: 'Cron（五段）', prompt: '任务指令',
  limits: '优先级与限额', priority: '优先级 (0–2)', seconds: '超时秒数 (1–180)', tokens: 'Token 上限', usd: '预算（美元）',
  readOnly: '独立只读任务（禁止写入和 MCP）',
  expected: '预期交付的文本文件路径（可选）', verified: '上次核验通过的结果',
  zone: '时区', add: '创建任务', refresh: '刷新', close: '关闭', confirm: '确认删除？',
  waiting: '等待执行', running: '执行中', failed: '执行失败', done: '已完成', error: '操作失败',
  next: '下次执行', result: '查看结果', empty: '暂无', new: '新建文件', overwrite: '覆盖已有文件？',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

export function Console({ request, view, visible, close, reference, disabled, managed, onTaskActivity, openTab, openPlugins }: {
  openPlugins: () => void;
  openTab: Ref<(tab: Tab) => void>;
  onTaskActivity: (active: boolean) => void;
  managed: boolean;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  view: (id: string) => void;
  reference: (path: string) => void;
  visible: boolean; close: () => void; disabled: boolean;
}) {
  const [tab, switchTab] = useState<keyof typeof Tab>(Tab.files);
  const [wide, expand] = useState(false);
  const [history, setHistory] = useState('');
  function navigate(key: Tab) { switchTab(key); setHistory(''); }
  useImperativeHandle(openTab, () => navigate, []);
  function inspect(id: string) { setHistory(id); switchTab(Tab.runs); }
  const manualKey = useRef(new Map<string, string>());
  const [tasks, schedule] = useState<Task[]>([]);
  const [servers, sync] = useState<string[]>([]);
  const [prompt, change] = useState('');
  const [limits, configure] = useState<Record<string, number | undefined>>({});
  const [readOnly, setReadOnly] = useState(false);
  const [expectedFile, setExpectedFile] = useState('');
  const [cron, setCron] = useState('0 9 * * *');
  const [zone, setZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [error, warn] = useState(false);
  const [busy, wait] = useState(false);
  async function refresh() {
    const info = await (await request(Route.agent)).json();
    sync(info.mcp.filter((s: { enabled: boolean }) => s.enabled)
      .map((s: { name: string; transport: string }) => s.name + ' · ' + s.transport));

    schedule(await (await request(Route.tasks)).json());
  }
  async function run(fn: () => Promise<void>) {
    warn(false);
    wait(true);
    try { await fn(); } catch { warn(true); } finally { wait(false); }
  }
  useEffect(() => {
    if (visible && tab === Tab.tasks) void run(refresh);
    // Reload the task list when switching to it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tab]);
  function remove(path: string, value: object) {
    if (confirm(t('confirm'))) void run(async () => {
      await request(path, { method: 'DELETE', body: JSON.stringify(value) });
      await refresh();
    });
  }
  return <div hidden={!visible} className={wide ? 'dock wide' : 'dock'}>
    <div className="tools dock-tabs">
      {Object.values(Tab).map(key => <button key={key} aria-current={tab === key}
        onClick={() => navigate(key)}>{t(key)}</button>)}
      <button title={t(wide ? 'shrink' : 'expand')} onClick={() => expand(!wide)}>{wide ? <Minimize2 /> : <Maximize2 />}</button>
      <button title={t('close')} onClick={close}><X /></button>
    </div>
    <div hidden={tab !== Tab.files}><Files disabled={disabled} request={request} visible={visible && tab === Tab.files} reference={reference} /></div>
    {visible && tab === Tab.extensions && <Extensions openPlugins={openPlugins} managed={managed} request={request} disabled={disabled} />}
    {visible && tab === Tab.runs && <RunMonitor onTaskActivity={onTaskActivity} key={history} request={request} taskId={history}
      clear={() => inspect('')} changed={refresh} view={id => { if (!disabled) view(id); }} />}
    <div hidden={tab !== Tab.tasks}>
      <button disabled={busy} onClick={() => run(refresh)}>{t('refresh')}</button>
      {error && <em role="alert">{t('error')}</em>}
      <fieldset disabled={busy}>
        <h3>MCP</h3>{servers.join(', ') || t('empty')}
        <h3>{t('tasks')}</h3>
        <label>{t('schedule')}<input value={cron} onChange={e => setCron(e.target.value)} /></label>
        <label>{t('zone')}<input value={zone} onChange={e => setZone(e.target.value)} /></label>
        <label><input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} /> {t('readOnly')}</label>
        <details><summary>{t('limits')}</summary>
          {(['priority', 'seconds', 'tokens', 'usd'] as const).map(key =>
            <label key={key}>{t(key)}<input type="number" value={limits[key] ?? ''}
              min={key === 'priority' ? 0 : key === 'usd' ? 0.000001 : 1} max={key === 'priority' ? 2 : key === 'seconds' ? 180 : undefined}
              step={key === 'usd' ? 'any' : 1} onChange={e => configure({ ...limits, [key]: e.target.value ? e.target.valueAsNumber : undefined })} />
            </label>)}
        </details>
        <label>{t('expected')}<input disabled={readOnly} value={expectedFile} onChange={e => setExpectedFile(e.target.value)} /></label>
        <textarea placeholder={t('prompt')} value={prompt} onChange={e => change(e.target.value)} />
        <button disabled={!prompt.trim()} onClick={() => run(async () => {
          await request(Route.tasks, { method: 'POST', body: JSON.stringify({ schedule: cron, zone, prompt, readOnly, limits, expectedFile: readOnly ? undefined : expectedFile.trim() || undefined }) });
          change('');
          setExpectedFile('');
          setReadOnly(false);
          configure({});
          await refresh();
        })}>{t('add')}</button>
        {tasks.map(task => <article key={task.id}>
          <b>{task.prompt}</b>
          <div>{task.schedule} · {task.zone} · {runLabel(task.status)}</div>
          {!!task.readOnly && <small>{t('readOnly')}</small>}
          {task.expectedFile && <small>{task.expectedFile}</small>}
          {task.delivery && <DeliveryStatus run={task} task />}
          {task.enabled !== 0 && <div>{t('next')} {new Date(task.due).toLocaleString()}</div>}
          {task.result && <button disabled={disabled} onClick={() => view(task.result!)}>{t(task.expectedFile ? 'verified' : 'result')}</button>}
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
    </div>
  </div>;
}
