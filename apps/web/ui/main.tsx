import './style.css';

import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { Action, type Frame, isActive, type Message, Progress, Role, Route, type RunEvent, type Session, State } from '../contract';
import { Center } from './Center';
import { Console } from './Console';
import { requestKey } from './RunMonitor';

const en = {
  connecting: 'Connecting to your runtime…',
  admin: 'Open admin console', chat: 'Go to chat', sso: 'Enterprise SSO', token: 'Access token', login: 'Connect', logout: 'Sign out', new: 'New chat', more: 'Show more',
  delete: 'Delete', confirm: 'Delete this chat permanently?', ask: 'How can I help?',
  send: 'Send', stop: 'Stop', error: 'Request failed. Check your connection and try again.',
  auth: 'Invalid access token', you: 'You', history: 'History',
  check: 'Check Server → Run history before resubmitting. The agent may still be running.',
  reconnect: 'Connection lost. Recovering progress…',
};
const zh: typeof en = {
  connecting: '正在连接你的运行环境…',
  admin: '进入管理后台', chat: '返回对话', sso: '企业单点登录', token: '访问令牌', login: '连接', logout: '退出', new: '新对话', more: '加载更多',
  delete: '删除', confirm: '永久删除此对话？', ask: '有什么可以帮你的？',
  send: '发送', stop: '停止', error: '请求失败，请检查连接后重试。',
  auth: '访问令牌无效', you: '你', history: '历史对话',
  check: '请在“服务器 → 执行记录”中确认结果，Agent 可能仍在运行，请勿重复提交。',
  reconnect: '连接中断，正在恢复执行进度…',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const brand = <strong><img src="/logo.png" alt="" /> LobsterAI</strong>;

function App() {
  const [token, setToken] = useState('');
  const [connected, connect] = useState(false);
  const [agent, enable] = useState(false);
  const [dashboard, setDashboard] = useState(false);
  const [managed, setManaged] = useState(false);
  const [sso, setSso] = useState(false);
  const [owner, setOwner] = useState('');
  const [sessions, list] = useState<Session[]>([]);
  const [more, setMore] = useState(false);
  const [messages, show] = useState<Message[]>([]);
  const [id, select] = useState<string>();
  const [draft, edit] = useState('');
  const [error, warn] = useState('');
  const [busy, wait] = useState(false);
  const [stream, setStream] = useState<AbortController>();
  const currentRun = useRef<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const retry = useRef<{ session?: string; prompt: string; key: string } | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView();
  }, [messages]);

  async function run(action: () => Promise<void>) {
    wait(true);
    warn('');
    try { await action(); } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        warn(t(e instanceof Response && e.status === 401 ? 'auth' : 'error'));
      }
    } finally { wait(false); }
  }

  async function request(path: string, init?: RequestInit) {
    const res = await fetch(path, { ...init, headers: {
      ...(owner && { 'X-Lobster-Account': owner }), ...(token.trim() && { Authorization: 'Bearer ' + token.trim() }), 'X-Lobster': '1', 'Content-Type': 'application/json', ...init?.headers,
    } });
    if (!res.ok) throw res;
    const account = res.headers.get('x-lobster-owner');
    if (account) setOwner(account);
    return res;
  }

  async function refresh(append = false) {
    if (!connected) enable((await (await request(Route.agent)).json()).enabled);
    const page = await (await request(Route.sessions + '?offset=' + (append ? sessions.length : 0))).json();
    list(append ? sessions.concat(page.items) : page.items);
    setMore(page.more);
    connect(true);
  }

  async function open(next?: string) {
    show(next ? await (await request(Route.sessions + '/' + next)).json() : []);
    select(next);
    edit('');
  }

  async function reconnect(runId: string, pending: Message[], signal: AbortSignal) {
    warn(t('reconnect'));
    let after = 0, content = '', failures = 0;
    while (!signal.aborted) {
      try {
        const path = Route.runs + '/' + runId + '/events?after=' + after;
        const data = await (await request(path, { signal })).json();
        if (data.deleted) return false;
        failures = 0;
        const events: RunEvent[] = data.events;
        for (const event of events) {
          after = event.seq;
          if (event.kind === Progress.text) content += event.text;
        }
        show([...pending, { role: Role.assistant, content }]);
        warn('');
        if (events.length === 100) continue;
        if (!isActive(data.status)) {
          retry.current = undefined;
          if (data.status !== State.done) return false;
          select(data.session);
          return true;
        }
      } catch {
        if (signal.aborted || ++failures >= 5) return false;
        warn(t('reconnect'));
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
  }

  async function submit() {
    const controller = new AbortController();
    setConnecting(agent);
    const key = retry.current?.prompt === draft && retry.current.session === id ? retry.current.key : requestKey();
    retry.current = { session: id, prompt: draft, key };
    setStream(controller);
    const pending = [...messages, { role: Role.user, content: draft }];
    show(pending);
    edit('');
    try {
      const res = await request(Route.chat, {
        headers: { 'Idempotency-Key': key },
        method: 'POST', body: JSON.stringify({ id, prompt: draft }), signal: controller.signal,
      });
      currentRun.current = res.headers.get('X-Run-Id');
      setConnecting(false);
      let rest = '', content = '', saved = '';
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const lines = (rest + chunk.value).split('\n');
        rest = lines.pop()!;
        for (const line of lines) {
          const frame: Frame = JSON.parse(line);
          if ('error' in frame) {
            retry.current = undefined;
            throw new Error();
          }
          if ('id' in frame) saved = frame.id;
          else content += frame.text;
        }
        show([...pending, { role: Role.assistant, content }]);
      }
      if (!saved) throw new Error();
      select(saved);
      retry.current = undefined;
    } catch (e) {
      if (!currentRun.current || !retry.current || controller.signal.aborted ||
          !await reconnect(currentRun.current, pending, controller.signal)) {
        show(messages);
        edit(draft);
        if (agent && !(e instanceof Response) && !controller.signal.aborted) {
          warn(t('check'));
          return;
        }
        throw e;
      }
    } finally { setConnecting(false); setStream(undefined); currentRun.current = null; }
    await refresh();
  }

  async function enter(adminOnly: boolean) {
    const identity = await (await request(Route.identity)).json();
    setOwner(identity.owner);
    if (adminOnly && identity.admin) setDashboard(true);
    else await refresh();
  }
  useEffect(() => {
    let disposed = false;
    void fetch(Route.auth).then(async response => {
      if (!response.ok) return;
      const status = await response.json();
      if (disposed) return;
      setManaged(true);
      setSso(status.sso);
      if (status.authenticated) {
        const direct = location.hash === '#admin' || sessionStorage.getItem('admin-login') === '1';
        sessionStorage.removeItem('admin-login');
        void run(() => enter(direct));
      }
    }).catch(() => {});
    return () => { disposed = true; };
    // Only restore a cookie session on page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!owner || (!connected && !dashboard)) return;
    const timer = setInterval(() => {
      if (document.querySelector('dialog.center[open][data-renew], dialog.center[open] fieldset:disabled')) return;
      void fetch(Route.identity, { headers: token ? { Authorization: 'Bearer ' + token.trim() } : {} })
        .then(async res => {
          if (res.status === 401 || (res.ok && (await res.json()).owner !== owner)) location.reload();
        }).catch(() => {});
    }, 60000);
    return () => clearInterval(timer);
  }, [owner, connected, token, dashboard]);

  async function logout() {
    if (owner && !token) await request(Route.logout, { method: 'POST' });
    location.reload();
  }
  if (dashboard && !connected) return <main className="enterprise standalone">
    <div>{brand}<button disabled={busy} onClick={() => run(() => refresh())}>{t('chat')}</button>
      <button disabled={busy} onClick={() => run(logout)}>{t('logout')}</button></div>
    <em>{error}</em>
    <Center request={request} disabled={busy} standalone />
  </main>;

  if (!connected) return <div className="entry"><form className="login" onSubmit={e => {
    e.preventDefault();
    void run(async () => {
      if (managed) {
        await request(Route.signIn, { method: 'POST' });
        return enter(false);
      }
      await refresh();
    });
  }}>{brand}<input type="password" placeholder={t('token')} required value={token}
    disabled={busy} onChange={e => { setOwner(''); setToken(e.target.value); }} />
    <button disabled={busy}>{t(busy ? 'connecting' : 'login')}</button>
    {managed && <button type="button" disabled={busy || !token.trim()} onClick={() => run(async () => {
      await request(Route.signIn, { method: 'POST' });
      await enter(true);
    })}>{t('admin')}</button>}
    {sso && <button type="button" disabled={busy} onClick={() => {
      if (location.hash === '#admin') sessionStorage.setItem('admin-login', '1');
      else sessionStorage.removeItem('admin-login');
      location.assign(Route.login);
    }}>{t('sso')}</button>}
    <em>{error}</em></form>
    {owner && <Center request={request} disabled={busy} />}</div>;

  return <>
    <aside>{brand}{owner && <small>{owner}</small>}<button disabled={busy} onClick={() => run(() => open())}>＋ {t('new')}</button>
      {agent && <Console request={request} disabled={busy} view={next => run(async () => {
        await refresh();
        await open(next);
      })} />}
      {owner && <Center request={request} disabled={busy} />}
      <small>{t('history')}</small>
      <nav>{sessions.map(s => <button key={s.id} disabled={busy} aria-current={id === s.id}
        onClick={() => run(() => open(s.id))}>{s.title}</button>)}
      {more && <button disabled={busy} onClick={() => run(() => refresh(true))}>{t('more')}</button>}</nav>
      <button disabled={busy} onClick={() => run(logout)}>{t('logout')}</button>
    </aside>
    <main>
      {id && <button disabled={busy} onClick={() => {
        if (confirm(t('confirm'))) void run(async () => {
          await request(Route.sessions + '/' + id, { method: 'DELETE' });
          await open();
          await refresh();
        });
      }}>{t('delete')}</button>}
      <section>{!messages.length && <h1>{t('ask')}</h1>}
        {messages.map((m, i) => <article key={i}><b>{m.role === Role.user ? t('you') : 'LobsterAI'}</b>
          <div>{m.content}</div></article>)}<div ref={end} /></section>
      <em>{error}</em>
      <form onSubmit={e => { e.preventDefault(); if (!busy && draft.trim()) void run(submit); }}>
        <textarea placeholder={t('ask')} disabled={busy} maxLength={16000} value={draft}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }} onChange={e => edit(e.target.value)} />
        {stream ? <button type="button" disabled={connecting} onClick={async () => {
          if (currentRun.current) {
            try {
              await request(Route.runs + '/' + currentRun.current + '/' + Action.cancel, { method: 'POST' });
            } catch { warn(t('error')); return; }
          }
          retry.current = undefined;
          stream.abort();
        }}>{t('stop')}</button>
          : <button disabled={busy || !draft.trim()}>{t('send')}</button>}
      </form>
    </main>
  </>;
}
createRoot(document.getElementById('root')!).render(<App />);
