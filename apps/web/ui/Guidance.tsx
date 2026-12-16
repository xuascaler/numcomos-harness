import { ArrowUp } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';

import { Action, type Guidance, guidanceLimit, Route } from '../contract';
import { requestKey } from './operationId';

const en = {
  received: 'Received', delivered: 'Sent to model', undelivered: 'Not sent', uncertain: 'Delivery unconfirmed',
  hint: 'Add a constraint to this run. Tool approvals stay separate.', send: 'Add instruction',
  conflict: 'Not accepted. Check pending approvals, run status and the eight-instruction limit.',
  failed: 'Receipt unavailable. Retry with the same text to check it.',
};
const zh: typeof en = {
  received: '已收到', delivered: '已传给模型', undelivered: '未送达', uncertain: '送达情况待核对',
  hint: '给本次执行补充要求。工具调用仍需单独审批。', send: '追加指令',
  conflict: '未接收，请检查待审批操作、执行状态及每次最多 8 条的限制。',
  failed: '暂时无法确认收件，请用相同内容重试。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

export function GuidanceLog({ items }: { items: Guidance[] }) {
  const latest = new Map(items.map(item => [item.id, item]));
  if (!latest.size) return null;
  return <div className="guidance-log" aria-live="polite">
    {[...latest.values()].map(item => <div key={item.id}>
      <b>{t(item.status)}</b> {item.text}
    </div>)}
  </div>;
}

export function GuidanceComposer({ id, request, children }: {
  id: string; request: (path: string, init?: RequestInit) => Promise<Response>; children?: ReactNode;
}) {
  const [text, edit] = useState('');
  const [sending, wait] = useState(false);
  const [error, warn] = useState('');
  const retry = useRef<{ text: string; key: string } | undefined>(undefined);
  async function submit() {
    if (sending || !text.trim()) return;
    wait(true);
    warn('');
    const key = retry.current?.text === text ? retry.current.key : requestKey();
    retry.current = { text, key };
    try {
      await request(Route.runs + '/' + id + '/' + Action.guidance, {
        method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ text }),
      });
      retry.current = undefined;
      edit('');
    } catch (e) { warn(t(e instanceof Response && e.status === 409 ? 'conflict' : 'failed')); }
    finally { wait(false); }
  }
  return <form className="composer steer" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <textarea aria-label={t('send')} placeholder={t('hint')} maxLength={guidanceLimit} value={text} disabled={sending}
      onChange={e => edit(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void submit();
        }
      }} />
    {error && <em role="alert">{error}</em>}
    <div className="tools">{children}<button disabled={sending || !text.trim()}><ArrowUp />{t('send')}</button></div>
  </form>;
}
