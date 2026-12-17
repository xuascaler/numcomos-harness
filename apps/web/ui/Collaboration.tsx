import { useEffect, useState } from 'react';

import { type Approval, Decision, Progress, Route, type RunEvent, Specialist, State } from '../contract';
import { sampleTime, useVisibleRevision } from './visibility';

const en = {
  queued: 'Queued', interrupted: 'Interrupted',
  sleeping: 'Runtime asleep · Last sample', team: 'Team', analyst: 'Analyst', planner: 'Planner', reviewer: 'Reviewer',
  help: 'Each selected agent uses a separate read-only model session. Additional usage is billed.',
  allow: 'Allow once', deny: 'Deny', cancelled: 'Cancelled', timeout: 'Expired', pending: 'Waiting for approval',
  approvals: 'Tool approvals', empty: 'No pending requests', error: 'Unable to confirm. Refresh to check the request.',
  task: 'Scheduled task', chat: 'Chat', expires: 'Expires', running: 'Working', done: 'Completed', failed: 'Unavailable',
};
const zh: typeof en = {
  queued: '排队中', interrupted: '已中断',
  sleeping: '运行环境已休眠 · 上次采样', team: '多 Agent 协作', analyst: '分析', planner: '规划', reviewer: '复核',
  help: '每个选中的角色会使用一个独立的只读模型会话，产生额外用量。',
  allow: '仅允许一次', deny: '拒绝', cancelled: '已取消', timeout: '已过期', pending: '等待审批',
  approvals: '工具审批', empty: '暂无待审批请求', error: '未能确认结果，请刷新核对请求。',
  task: '定时任务', chat: '对话', expires: '截止', running: '工作中', done: '已完成', failed: '不可用',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
type Request = (url: string, init?: RequestInit) => Promise<Response>;
type Status = typeof State.running | typeof State.done | typeof State.failed | typeof State.cancelled;
export type Note = { role: Specialist; status: Status; text?: string };
export function TeamProgress({ team, events, active }: { team: Specialist[]; events: RunEvent[]; active: boolean }) {
  const latest = new Map<Specialist, Note>();
  for (const event of events) {
    if (event.kind !== Progress.specialist) continue;
    const note: Note = JSON.parse(event.text);
    latest.set(note.role, note);
  }
  return <div className="team-progress">{team.map(role => {
    const status = latest.get(role)?.status;
    return <span key={role} data-state={status}>{t(role)} · {
      !active && (!status || status === State.running) ? t('interrupted') : t(status ?? 'queued')
    }</span>;
  })}</div>;
}

export function CollaborationEvent({ event }: { event: RunEvent }) {
  if (event.kind === Progress.approval) {
    const { tool, decision, approvalId }: { tool: string; decision: Decision; approvalId?: string } = JSON.parse(event.text);
    return <div>{new Date(event.at).toLocaleTimeString()} · {tool} · {t(decision)} {approvalId && <small title={approvalId}>#{approvalId.slice(0, 8)}</small>}</div>;
  }
  const { role, status, text }: Note = JSON.parse(event.text);
  return <details><summary>{t(role)} · {t(status)}</summary>{text}</details>;
}

export function Collaboration({ request, team, change, busy, active, notes, taskActive }: {
  taskActive: boolean;
  request: Request; team: Specialist[]; change: (team: Specialist[]) => void;
  busy: boolean; active: boolean; notes: Note[];
}) {
  const [watch, toggle] = useState(false);
  const [items, list] = useState<Approval[]>([]);
  const [error, warn] = useState(false);
  const [sending, send] = useState(false);
  const [revision, refresh] = useState(0);
  const visible = useVisibleRevision();
  const [sample, setSample] = useState<number>();
  const polling = watch || active || taskActive || !!items.length;
  useEffect(() => {
    if (!visible) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let interval = 1200;
      try {
        const response = await request(Route.approvals);
        const result: Approval[] = await response.json();
        const time = sampleTime(response);
        if (time !== undefined) interval = 15000;
        if (!stop) { setSample(time); list(result); warn(false); }
      } catch { if (!stop && polling) warn(true); }
      if (!stop && polling) timer = setTimeout(poll, interval);
    }
    void poll();
    return () => { stop = true; clearTimeout(timer); };
  }, [request, polling, revision, visible]);
  async function decide(item: Approval, decision: Decision) {
    send(true);
    warn(false);
    try {
      await request(Route.approvals, { method: 'POST', body: JSON.stringify({ id: item.id, runId: item.runId, decision }) });
      list(prev => prev.filter(p => p.id !== item.id));
    } catch { warn(true); }
    finally { send(false); refresh(n => n + 1); }
  }
  return <div className="collaboration">
    <div className="tools">
      <details><summary>{t('team')} {team.length || ''}</summary>
        <small>{t('help')}</small>
        <div>{Object.values(Specialist).map(role => <label key={role}>
          <input type="checkbox" disabled={busy} checked={team.includes(role)}
            onChange={e => change(e.target.checked ? [...team, role] : team.filter(id => id !== role))} />
          {t(role)}</label>)}</div>
      </details>
      <button aria-current={watch} onClick={() => { toggle(!watch); warn(false); }}>{t('approvals')} {items.length || ''}</button>
    </div>
    {!active && notes.filter((note, index) => (note.status === State.done || note.status === State.failed) &&
      index === notes.findLastIndex(n => n.role === note.role)).map(note =>
      <details key={note.role}><summary>{t(note.role)} · {t(note.status)}</summary>{note.text}</details>)}
    {active && team.map(role => {
      const note = notes.findLast(n => n.role === role);
      return <small key={role}>{t(role)} · {t(note?.status ?? State.running)} </small>;
    })}
    {watch && sample !== undefined && <small>{t('sleeping')} {sample ? new Date(sample).toLocaleString() : '—'}</small>}
    {watch && sample === undefined && !items.length && <small>{t('empty')}</small>}
    {error && <em>{t('error')}</em>}
    {items.map(item => <div key={item.id} className="approval">
      <b>{t(item.scheduled ? 'task' : 'chat')} · {item.tool}</b>
      <small> · {t('expires')} {new Date(item.expires).toLocaleTimeString()}</small>
      <div>{item.prompt.slice(0, 160)}</div>
      <pre>{JSON.stringify(item.args, null, 2)}</pre>
      <button disabled={sending} onClick={() => decide(item, Decision.deny)}>{t('deny')}</button>
      <button disabled={sending} className="accent" onClick={() => decide(item, Decision.allow)}>{t('allow')}</button>
    </div>)}
  </div>;
}
