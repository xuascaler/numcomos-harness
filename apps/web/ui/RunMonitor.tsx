import { useEffect, useRef, useState } from 'react';

import { Action, isActive, Progress, Route, type Run, type RunEvent, State } from '../contract';
import { CollaborationEvent, TeamProgress } from './Collaboration';
import { DeliveryStatus } from './DeliveryStatus';
import { GuidanceComposer, GuidanceLog } from './Guidance';
import { OfficeProof } from './OfficeAssistant';
import { observeHeaders, sampleTime, useVisibleRevision } from './visibility';

const en = {
  usage: 'Reported tokens', estimate: 'Estimated cost',
  queued: 'Queued for model', consulting: 'Consulting specialists', inferring: 'Model running', usingTool: 'Tool running',
  approving: 'Awaiting approval', committing: 'Saving result', budget: 'Run budget exceeded or pricing unavailable',
  sleeping: 'Asleep · Last sample', wake: 'Wake and refresh', title: 'Run history', older: 'Older', latest: 'Latest', all: 'All runs', cancel: 'Stop',
  done: 'Completed', failed: 'Failed', running: 'Running', waiting: 'Waiting',
  cancelled: 'Cancelled', cancelling: 'Stopping', archived: 'Reviewed', review: 'Review required',
  failedLoad: 'Could not refresh runs', result: 'Open chat', removed: 'Result deleted',
  confirm: 'Check external actions first. Acknowledge this run and allow future work without replaying it?',
  acknowledge: 'Reviewed · unblock', empty: 'No runs', restart: 'Interrupted on restart',
  timeout: 'Time limit reached', execution: 'Agent execution failed', storage: 'Awaiting database commit',
  uncertain: 'Dispatch outcome unknown', cancellation: 'Stop unconfirmed', legacy: 'Legacy record · incomplete history',
  dispatch: 'Dispatching', accepted: 'Agent accepted', details: 'Progress and configuration',
  tool: 'Tool', download: 'Download snapshot',
  scheduled: 'Scheduled', manual: 'Manual', chat: 'Chat', active: 'Active', ready: 'Ready', offline: 'Unavailable',
};
const zh: typeof en = {
  usage: '已上报 Token', estimate: '预估费用',
  queued: '等待模型额度', consulting: '多 Agent 协作中', inferring: '模型推理中', usingTool: '工具执行中',
  approving: '等待审批', committing: '保存结果中', budget: '超出任务预算或缺少模型定价',
  sleeping: '已休眠 · 上次采样', wake: '唤醒并刷新', title: '执行记录', older: '更早记录', latest: '最新记录', all: '全部执行', cancel: '停止',
  done: '已完成', failed: '失败', running: '运行中', waiting: '等待中',
  cancelled: '已取消', cancelling: '正在停止', archived: '已核对', review: '待核对',
  failedLoad: '刷新执行记录失败', result: '打开会话', removed: '结果已删除',
  confirm: '请先确认外部操作的结果。确认已核对并允许后续执行？本次不会重放。',
  acknowledge: '已核对，解除暂停', empty: '暂无执行记录', restart: '重启时中断',
  timeout: '执行超时', execution: 'Agent 执行失败', storage: '等待数据库提交',
  uncertain: '无法确认派发结果', cancellation: '取消未确认', legacy: '旧版记录，历史信息不完整',
  dispatch: '正在派发', accepted: 'Agent 已接收', details: '进度与配置',
  tool: '工具', download: '下载快照',
  scheduled: '定时', manual: '手动', chat: '对话', active: '运行中', ready: '已就绪', offline: '不可用',
};
export const runLabel = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
type Request = (path: string, init?: RequestInit) => Promise<Response>;

function Timeline({ run, request }: { run: Run; request: Request }) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [failed, fail] = useState(false);
  const visible = useVisibleRevision();
  const cursor = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await request(Route.runs + '/' + run.id + '/events?after=' + (cursor.current ?? 0),
          cursor.current === undefined ? {} : { headers: observeHeaders });
        if (sampleTime(response) !== undefined) {
          if (!stopped && isActive(run.status)) timer = setTimeout(poll, 3000);
          return;
        }
        const data = await response.json();
        if (stopped) return;
        const items: RunEvent[] = data.events;
        fail(false);
        if (items.length) {
          cursor.current = items[items.length - 1].seq;
          setEvents(previous => previous.concat(items));
        }
        if (items.length === 100 || isActive(data.status)) timer = setTimeout(poll, items.length === 100 ? 0 : 1000);
      } catch {
        if (!stopped) { fail(true); timer = setTimeout(poll, 3000); }
      }
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [request, run.id, run.status, visible]);
  const { team, evidence } = JSON.parse(run.snapshot);
  const saved = events.find(event => event.kind === Progress.applied);
  const proof = events.find(e => e.kind === Progress.delivery);
  const verified = proof && JSON.parse(proof.text).fileId;
  return <div className="timeline">
    {failed && <em>{runLabel('failedLoad')}</em>}
    {!!team?.length && <TeamProgress team={team} events={events} active={isActive(run.status)} />}
    <small>{run.id} · {run.snapshot}</small>
    {evidence && <OfficeProof evidence={evidence} saved={saved && JSON.parse(saved.text).revision} />}
    {events.filter(e => e.kind === Progress.dispatch || e.kind === Progress.accepted).map(e =>
      <div key={e.seq}>{new Date(e.at).toLocaleTimeString()} {runLabel(e.kind as 'dispatch' | 'accepted')}</div>)}
    {events.filter(e => e.kind === Progress.approval || e.kind === Progress.specialist).map(event =>
      <CollaborationEvent key={event.seq} event={event} />)}
    <GuidanceLog items={events.filter(e => e.kind === Progress.guidance).map(e => JSON.parse(e.text))} />
    {run.status === State.running && run.scheduledAt === null && !evidence &&
      <GuidanceComposer id={run.id} request={request} />}
    {events.filter(e => e.kind === Progress.tool).map(e =>
      <div key={e.seq}>{new Date(e.at).toLocaleTimeString()} {runLabel('tool')} · {e.text}</div>)}
    {events.filter(e => e.kind === Progress.artifact).map(e => {
      const file = JSON.parse(e.text);
      return <button key={e.seq} title={file.digest} onClick={async () => {
        try {
          const data = await (await request(Route.runs + '/' + run.id + '/files/' + file.fileId)).json();
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob([data.content], { type: 'text/plain' }));
          link.download = data.name;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        } catch { fail(true); }
      }}>{verified === file.fileId && '✓ '}{runLabel('download')} · {file.name} ({file.size} B)</button>;
    })}
    <div>{events.filter(e => e.kind === Progress.text).map(e => e.text).join('')}</div>
  </div>;
}

export function RunMonitor({ request, view, taskId, clear, changed, onTaskActivity }: {
  onTaskActivity: (active: boolean) => void;
  request: Request; view: (session: string) => void; taskId?: string; clear: () => void; changed: () => Promise<void>;
}) {
  const [items, setItems] = useState<Run[]>([]);
  const watching = items.some(run => run.taskId && isActive(run.status));
  useEffect(() => {
    onTaskActivity(watching);
    return () => onTaskActivity(false);
  }, [onTaskActivity, watching]);
  const [cursor, setCursor] = useState<number>();
  const [selected, select] = useState<string>();
  const [failed, fail] = useState(false);
  const [revision, reload] = useState(0);
  const visible = useVisibleRevision();
  const lastPage = useRef<string | undefined>(undefined);
  const [sample, setSample] = useState<number>();
  const [health, monitor] = useState<{ ready: boolean; active: number }>();
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const path = taskId ? Route.tasks + '/' + taskId + '/runs' : Route.runs;
    async function poll() {
      let interval = 2000;
      try {
        const page = path + (cursor ? '?cursor=' + cursor : '');
        const response = await request(page, lastPage.current === page ? { headers: observeHeaders } : {});
        const data = await response.json();
        if (stopped) return;
        lastPage.current = page;
        const status = await request(Route.agent, { headers: observeHeaders });
        const info = await status.json();
        if (stopped) return;
        const time = sampleTime(status) ?? sampleTime(response);
        if (time !== undefined) interval = 15000;
        setSample(time);
        if (time === undefined) setItems(data);
        monitor(info);
        fail(false);
      } catch { if (!stopped) fail(true); }
      if (!stopped) timer = setTimeout(poll, interval);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [cursor, taskId, request, revision, visible]);

  async function act(run: Run) {
    const review = run.status === State.review;
    if (review && !confirm(runLabel('confirm'))) return;
    try {
      await request(Route.runs + '/' + run.id + '/' + (review ? Action.acknowledge : Action.cancel), { method: 'POST' });
      await changed();
      reload(n => n + 1);
    } catch { fail(true); }
  }

  return <div className="runs">
    <h3>{runLabel('title')}</h3>
    {sample !== undefined && <div><small>{runLabel('sleeping')} {sample ? new Date(sample).toLocaleString() : '—'}</small>
      <button onClick={() => { lastPage.current = undefined; reload(n => n + 1); }}>{runLabel('wake')}</button></div>}
    {health && <small>DSH · {runLabel(health.ready ? 'ready' : 'offline')} · {runLabel('active')} {health.active}</small>}
    {taskId && <button onClick={clear}>{runLabel('all')}</button>}
    {cursor && <button onClick={() => setCursor(undefined)}>{runLabel('latest')}</button>}
    {failed && <em>{runLabel('failedLoad')}</em>}
    {!items.length && <p>{runLabel('empty')}</p>}
    {items.map(run => <article key={run.id}>
      <small>{runLabel(!run.taskId ? 'chat' : run.scheduledAt === null ? 'manual' : 'scheduled')}
        {run.started > 0 && ' · ' + new Date(run.started).toLocaleString()}
        {run.finished && run.started > 0 && ' · ' + Math.round((run.finished - run.started) / 1000) + 's'}</small>
      <div>{(JSON.parse(run.snapshot).evidence ? JSON.parse(run.prompt).instruction : run.prompt).slice(0, 120)}</div>
      <b>{runLabel(run.status === State.running && run.phase ? run.phase : run.status)}{run.failure && ' · ' + runLabel(run.failure)}</b>
      {!!run.meteredTokens && <small> · {runLabel('usage')} {run.meteredTokens.toLocaleString()}
        {run.meteredUsd != null && ` · ${runLabel('estimate')} $${run.meteredUsd.toFixed(6)}`}</small>}
      <DeliveryStatus run={run} task={!!run.taskId} />
      {!!run.deleted && run.status === State.done && <small> · {runLabel('removed')}</small>}
      {!run.deleted && run.status === State.done && <button onClick={() => view(run.session)}>{runLabel('result')}</button>}
      {(run.status === State.running || run.status === State.review) &&
        <button onClick={() => act(run)}>{runLabel(run.status === State.review ? 'acknowledge' : 'cancel')}</button>}
      <button onClick={() => select(selected === run.id ? undefined : run.id)}>{runLabel('details')}</button>
      {selected === run.id && <Timeline run={run} request={request} />}
    </article>)}
    {items.length === 30 && <button onClick={() => setCursor(items[29].cursor)}>{runLabel('older')}</button>}
  </div>;
}
