import './style.css';
import './studio.css';

import { ArrowUp, Download, FolderOpen, Menu, Monitor, Moon, Plus, Search, Square, Sun, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { Action, type Frame, type Guidance, isActive, type Message, Progress, Role, Route, type RunEvent, type Session, type SessionPage, type Specialist, State, type Submission } from '../contract';
import { Slot, type Tab } from '../uiPlugins';
import { Center } from './Center';
import { Collaboration, type Note } from './Collaboration';
import { Console } from './Console';
import { download } from './download';
import { GuidanceComposer, GuidanceLog } from './Guidance';
import { requestKey } from './operationId';
import { Preview } from './Preview';
import { discardOtherAccount, forget, receipt, remember } from './submission';
import { PluginManager, PluginSlot, WelcomeTitle } from './UiPlugins';
import { useUiPlugins } from './useUiPlugins';
import { observeHeaders, sampleTime, useVisibleRevision } from './visibility';

const Theme = { system: 'system', light: 'light', dark: 'dark' } as const;
const viewport = window.matchMedia('(max-width: 900px)');
const compact = () => viewport.matches;
const en = {
  earlier: 'Load earlier messages', recovering: 'Restoring your last submission…',
  fork: 'Branch from here', branch: 'Branch', system: 'System', light: 'Light', dark: 'Dark', menu: 'Toggle sidebar', workspace: 'Workspace',
  hint: 'Shift + Enter for a new line', ready: 'Connected', copy: 'Copy', copied: 'Copied',
  search: 'Search chats', export: 'Export Markdown',
  connecting: 'Connecting to your runtime…',
  admin: 'Open admin console', chat: 'Go to chat', sso: 'Enterprise SSO', token: 'Access token', login: 'Connect', logout: 'Sign out', new: 'New chat', more: 'Show more',
  delete: 'Delete', confirm: 'Delete this chat permanently?', ask: 'How can I help?',
  send: 'Send', stop: 'Stop', error: 'Request failed. Check your connection and try again.',
  auth: 'Invalid access token', you: 'You', history: 'History',
  check: 'Check Workspace → Run history before resubmitting. The agent may still be running.',
  reconnect: 'Connection lost. Recovering progress…',
};
const zh: typeof en = {
  earlier: '加载更早消息', recovering: '正在找回上次提交…',
  fork: '从此处分叉', branch: '分支', system: '跟随系统', light: '浅色', dark: '深色', menu: '切换侧栏', workspace: '工作台',
  hint: 'Shift + Enter 换行', ready: '已连接', copy: '复制', copied: '已复制',
  search: '搜索对话', export: '导出 Markdown',
  connecting: '正在连接你的运行环境…',
  admin: '进入管理后台', chat: '返回对话', sso: '企业单点登录', token: '访问令牌', login: '连接', logout: '退出', new: '新对话', more: '加载更多',
  delete: '删除', confirm: '永久删除此对话？', ask: '有什么可以帮你的？',
  send: '发送', stop: '停止', error: '请求失败，请检查连接后重试。',
  auth: '访问令牌无效', you: '你', history: '历史对话',
  check: '请在“工作台 → 执行记录”中确认结果，Agent 可能仍在运行，请勿重复提交。',
  reconnect: '连接中断，正在恢复执行进度…',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const brand = <strong><img src="/logo.png" alt="" /> LobsterAI</strong>;

function App() {
  const [sidebar, toggleSidebar] = useState(() => !compact());
  const [taskActive, setTaskActive] = useState(false);
  const [panel, setPanel] = useState(() => !compact() && localStorage.getItem('lobster.panel') !== 'closed');
  const [theme, setTheme] = useState(() => Object.values(Theme).find(v => v === localStorage.getItem('lobster.theme')) ?? Theme.system);
  const [copied, setCopied] = useState<number>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const drafts = useRef(new Map<string, string>());
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('lobster.theme', theme);
  }, [theme]);
  function dock(visible: boolean) {
    if (compact()) toggleSidebar(false);
    else localStorage.setItem('lobster.panel', visible ? 'open' : 'closed');
    setPanel(visible);
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
        if (compact()) toggleSidebar(false);
        setPanel(false);
      }
    }
    function layout() {
      toggleSidebar(!compact());
      setPanel(!compact() && localStorage.getItem('lobster.panel') !== 'closed');
    }
    viewport.addEventListener('change', layout);
    window.addEventListener('keydown', key);
    return () => {
      viewport.removeEventListener('change', layout);
      window.removeEventListener('keydown', key);
    };
  }, []);
  const [token, setToken] = useState('');
  const [connected, connect] = useState(false);
  const [agent, enable] = useState(false);
  const [dashboard, setDashboard] = useState(false);
  const [managed, setManaged] = useState(false);
  const [sso, setSso] = useState(false);
  const [owner, setOwner] = useState('');
  const [sessions, list] = useState<Session[]>([]);
  const [query, changeQuery] = useState('');
  const [filter, applyFilter] = useState('');
  const [nextSession, setNextSession] = useState<number | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [skipped, setSkipped] = useState(0);
  const prepend = useRef<number | null>(null);
  const thread = useRef<HTMLElement>(null);
  const scope = useRef('');
  const [messages, show] = useState<Message[]>([]);
  const [id, select] = useState<string>();
  const [draft, edit] = useState('');
  const [error, warn] = useState('');
  const [busy, wait] = useState(false);
  const [team, setTeam] = useState<Specialist[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [guidance, setGuidance] = useState<Guidance[]>([]);
  const [stream, setStream] = useState<AbortController>();
  const currentRun = useRef<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const retry = useRef<{ session?: string; prompt: string; key: string; team: string } | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (prepend.current !== null && thread.current) {
      thread.current.scrollTop = thread.current.scrollHeight - prepend.current;
      prepend.current = null;
    } else end.current?.scrollIntoView();
  }, [messages, guidance]);

  async function run(action: () => Promise<void>) {
    wait(true);
    warn('');
    try { await action(); } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        warn(t(e instanceof Response && e.status === 401 ? 'auth' : 'error'));
      }
    } finally { wait(false); }
  }

  const request = useCallback(async (path: string, init?: RequestInit) => {
    const res = await fetch(path, { ...init, headers: {
      ...(owner && { 'X-Lobster-Account': owner }), ...(token.trim() && { Authorization: 'Bearer ' + token.trim() }), 'X-Lobster': '1', 'Content-Type': 'application/json', ...init?.headers,
    } });
    if (!res.ok) throw res;
    const account = res.headers.get('x-lobster-owner');
    if (account) setOwner(account);
    return res;
  }, [owner, token]);

  async function refresh(append = false, term = filter) {
    let saved: string | undefined;
    if (!connected) {
      const info = await (await request(Route.agent)).json();
      enable(info.enabled);
      scope.current = info.scope;
      if (info.enabled) saved = receipt(info.scope);
      else forget();
    }
    const path = Route.sessions + '?q=' + encodeURIComponent(term) + (append && nextSession ? '&before=' + nextSession : '');
    const page = await (await request(path)).json();
    applyFilter(term);
    list(append ? sessions.concat(page.items) : page.items);
    setNextSession(page.next);
    connect(true);
    if (saved) await restore(saved);
  }

  function display(page: SessionPage) {
    show(page.messages);
    setBefore(page.next);
    setSkipped(page.skipped);
  }

  async function history(session: string, cursor?: number): Promise<SessionPage> {
    return (await request(Route.sessions + '/' + session + (cursor ? '?before=' + cursor : '?page=1'))).json();
  }

  async function earlier() {
    if (!before || !id) return;
    const page = await history(id, before);
    if (thread.current) prepend.current = thread.current.scrollHeight - thread.current.scrollTop;
    display({ ...page, messages: [...page.messages, ...messages] });
  }

  async function exportChat(session: string) {
    const latest = guidance.length ? await history(session) : undefined;
    const chunks = [latest ? latest.messages : messages];
    let cursor = latest ? latest.next : before;
    while (cursor) {
      const page = await history(session, cursor);
      chunks.push(page.messages);
      cursor = page.next;
    }
    download(session + '.md', new Blob([chunks.reverse().flat().map(m =>
      '## ' + (m.role === Role.user ? t('you') : 'LobsterAI') + '\n\n' + m.content).join('\n\n'),
    ], { type: 'text/markdown;charset=utf-8' }));
  }

  async function open(next?: string) {
    display(next ? await history(next) : { messages: [], next: null, skipped: 0 });
    drafts.current.set(id ?? '', draft);
    select(next);
    setNotes([]);
    setGuidance([]);
    setTeam([]);
    edit(drafts.current.get(next ?? '') ?? '');
    setCopied(undefined);
    if (compact()) { toggleSidebar(false); setPanel(false); }
  }

  async function lookup(key: string, signal: AbortSignal): Promise<Submission> {
    return (await request(Route.submissions, { signal, headers: { 'Idempotency-Key': key } })).json();
  }

  async function restore(key: string) {
    const controller = new AbortController();
    setConnecting(true);
    setStream(controller);
    warn(t('recovering'));
    try {
      const item = await lookup(key, controller.signal);
      currentRun.current = item.id;
      setConnecting(false);
      display(item.history);
      if (item.history.messages.length) select(item.session);
      if (item.status === State.done) { forget(); warn(''); return; }
      if (!isActive(item.status)) { forget(); warn(t('check')); return; }
      const pending = [...item.history.messages, { role: Role.user, content: item.prompt }];
      show(pending);
      if (!await reconnect(item.id, pending, controller.signal)) {
        if (!controller.signal.aborted) warn(t('check'));
        return;
      }
      forget();
      const page = await (await request(Route.sessions)).json();
      list(page.items);
      setNextSession(page.next);
    } catch (e) {
      if (e instanceof Response && e.status === 404) forget();
      if (!controller.signal.aborted) warn(t('check'));
    } finally {
      currentRun.current = null;
      setConnecting(false);
      setStream(undefined);
    }
  }

  async function reconnect(runId: string, pending: Message[], signal: AbortSignal) {
    warn(t('reconnect'));
    setNotes([]);
    setGuidance([]);
    let after = 0, content = '', failures = 0;
    while (!signal.aborted) {
      try {
        if (document.hidden) {
          await new Promise(resolve => setTimeout(resolve, 500));
          continue;
        }
        const path = Route.runs + '/' + runId + '/events?after=' + after;
        const response = await request(path, { signal, headers: after ? observeHeaders : {} });
        if (sampleTime(response) !== undefined) return false;
        const data = await response.json();
        if (data.deleted) { forget(); return false; }
        failures = 0;
        const events: RunEvent[] = data.events;
        for (const event of events) {
          after = event.seq;
          if (event.kind === Progress.guidance) setGuidance(before => [...before, JSON.parse(event.text)]);
          if (event.kind === Progress.specialist) setNotes(before => [...before, JSON.parse(event.text)]);
          if (event.kind === Progress.text) content += event.text;
        }
        show([...pending, { role: Role.assistant, content }]);
        warn('');
        if (events.length === 100) continue;
        if (!isActive(data.status)) {
          forget();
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
    setNotes([]);
    setGuidance([]);
    const key = retry.current?.prompt === draft && retry.current.session === id && retry.current.team === team.join() ? retry.current.key : requestKey();
    if (agent) remember(scope.current, key);
    retry.current = { session: id, prompt: draft, key, team: team.join() };
    setStream(controller);
    const pending = [...messages, { role: Role.user, content: draft }];
    show(pending);
    drafts.current.delete(id ?? '');
    edit('');
    try {
      const res = await request(Route.chat, {
        headers: { 'Idempotency-Key': key },
        method: 'POST', body: JSON.stringify({ id, prompt: draft, team }), signal: controller.signal,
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
            forget();
            retry.current = undefined;
            throw new Error();
          }
          if ('guidance' in frame) setGuidance(before => [...before, frame.guidance]);
          else if ('specialist' in frame) {
            const note = JSON.parse(frame.specialist);
            setNotes(before => [...before, note]);
          } else if ('id' in frame) saved = frame.id;
          else content += frame.text;
        }
        show([...pending, { role: Role.assistant, content }]);
      }
      if (!saved) throw new Error();
      select(saved);
      forget();
      retry.current = undefined;
    } catch (e) {
      if (agent && !currentRun.current && retry.current && !controller.signal.aborted) {
        try { currentRun.current = (await lookup(key, controller.signal)).id; }
        catch (error) { if (error instanceof Response && error.status === 404) forget(); }
      }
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
    if (adminOnly && identity.admin) {
      discardOtherAccount(identity.owner);
      setDashboard(true);
    }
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

  const visible = useVisibleRevision();
  const plugins = useUiPlugins(request, connected || dashboard, visible, connected);
  const openTab = useRef<(tab: Tab) => void>(null);
  const openPlugins = useRef<() => void>(null);
  useEffect(() => {
    if (!visible || !owner || (!connected && !dashboard)) return;
    const checkIdentity = () => {
      if (document.querySelector('dialog.center[open][data-renew], dialog.center[open] fieldset:disabled')) return;
      void fetch(Route.identity, { headers: token ? { Authorization: 'Bearer ' + token.trim() } : {} })
        .then(async res => {
          if (res.status === 401 || (res.ok && (await res.json()).owner !== owner)) {
            forget();
            location.reload();
          }
        }).catch(() => {});
    };
    checkIdentity();
    const timer = setInterval(checkIdentity, 60000);
    return () => clearInterval(timer);
  }, [owner, connected, token, dashboard, visible]);

  async function logout() {
    forget();
    if (owner && !token) await request(Route.logout, { method: 'POST' });
    location.reload();
  }
  if (dashboard && !connected) return <main className="enterprise standalone">
    <div>{brand}<PluginManager state={plugins} managed standalone /><button disabled={busy} onClick={() => run(() => refresh())}>{t('chat')}</button>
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

  const stopButton = stream && <button type="button" disabled={connecting} onClick={async () => {
    if (currentRun.current) {
      try {
        await request(Route.runs + '/' + currentRun.current + '/' + Action.cancel, { method: 'POST' });
      } catch { warn(t('error')); return; }
    }
    forget();
    retry.current = undefined;
    stream.abort();
  }}><Square />{t('stop')}</button>;
  const { appearance } = plugins.layout;
  const slot = (position: Slot) => <PluginSlot slot={position} state={plugins}
    open={agent ? tab => { dock(true); openTab.current?.(tab); } : undefined}
    available={16000 - draft.length - (draft ? 1 : 0)}
    insert={busy ? undefined : text => {
      edit(value => value ? value + '\n' + text : text);
      if (compact()) dock(false);
      composer.current?.focus();
    }} />;
  return <div className="studio" data-palette={appearance.palette} data-density={appearance.density} data-width={appearance.width}>
    {sidebar && <button className="scrim" aria-label={t('menu')} onClick={() => toggleSidebar(false)} />}
    <aside hidden={!sidebar}><div className="tools">{brand}<button title={t('menu')} onClick={() => toggleSidebar(false)}><X /></button></div>
      <button className="accent" disabled={busy} onClick={() => run(() => open())}><Plus /> {t('new')}</button>
      {owner && <Center request={request} disabled={busy} />}
      {slot(Slot.sidebar)}
      <small>{t('history')}</small>
      <form className="search" onSubmit={e => {
        e.preventDefault();
        if (!busy) void run(() => refresh(false, query.trim()));
      }}>
        <input type="search" placeholder={t('search')} maxLength={128} disabled={busy} value={query}
          onChange={e => changeQuery(e.target.value)} />
        <button disabled={busy} aria-label={t('search')}><Search /></button>
      </form>
      <nav>{sessions.map(s => <button key={s.id} disabled={busy} aria-current={id === s.id}
        onClick={() => run(() => open(s.id))}>{s.branch ? '⑂ ' + t('branch') + ' ' + s.branch + ' · ' : ''}{s.title}</button>)}
      {nextSession && <button disabled={busy} onClick={() => run(() => refresh(true))}>{t('more')}</button>}</nav>
      <div className="profile"><small>{owner || 'LobsterAI'}</small>
        <button disabled={busy} onClick={() => run(logout)}>{t('logout')}</button></div>
    </aside>
    <main className="conversation">
      <header className="tools">
        <button title={t('menu')} onClick={() => { if (compact()) setPanel(false); toggleSidebar(!sidebar); }}><Menu /></button>
        <div className="chat-title">{sessions.find(s => s.id === id)?.title || (id ? messages[0]?.content : t('new'))}</div>
        {id && <div className="chat-actions">
        <button title={t('export')} disabled={busy} onClick={() => run(() => exportChat(id))}><Download /></button>
        <button title={t('delete')} disabled={busy} onClick={() => {
        if (confirm(t('confirm'))) void run(async () => {
          await request(Route.sessions + '/' + id, { method: 'DELETE' });
          await open();
          await refresh();
        });
      }}><Trash2 /></button></div>}
        <PluginManager state={plugins} managed={!!owner} opener={openPlugins} />
        <button title={t(theme)} onClick={() => setTheme(theme === Theme.system ? Theme.light : theme === Theme.light ? Theme.dark : Theme.system)}>
          {theme === Theme.system ? <Monitor /> : theme === Theme.light ? <Sun /> : <Moon />}</button>
        {agent && <button className="dock-toggle" title={t('workspace')} aria-current={panel} onClick={() => dock(!panel)}>
          <FolderOpen /><span>{t('workspace')}</span></button>}
      </header>
      {slot(Slot.banner)}
      <section ref={thread} className="thread">
        {before && <button disabled={busy} onClick={() => run(earlier)}>{t('earlier')}</button>}
        {!messages.length && <div className="welcome">
        <img src="/logo.png" alt="" /><WelcomeTitle text={appearance.welcome} fallback={t('ask')} /><small>● {agent ? 'DSH · ' : ''}{t('ready')}</small>
        {slot(Slot.welcome)}
      </div>}
        {messages.map((m, i) => <article key={i} className={m.role === Role.user ? 'question' : 'answer'}>
          <b>{m.role === Role.user ? t('you') : 'LobsterAI'}</b>
          {m.role === Role.user ? <div>{m.content}</div> : <Preview text={m.content} />}
          <button className="copy" onClick={() => run(async () => {
            await navigator.clipboard.writeText(m.content);
            setCopied(i);
          })} disabled={busy}>{t(copied === i ? 'copied' : 'copy')}</button>
          {id && m.role === Role.assistant && <button className="copy" disabled={busy} onClick={() => run(async () => {
            const branch = await (await request(Route.fork, { method: 'POST',
              body: JSON.stringify({ id, turn: skipped + (i + 1) / 2 }) })).json();
            changeQuery('');
            await refresh(false, '');
            await open(branch.id);
          })}>{t('fork')}</button>}
        </article>)}<GuidanceLog items={guidance} /><div ref={end} /></section>
      <em>{error}</em>
      {agent && <Collaboration taskActive={taskActive} request={request} busy={busy} active={!!stream} team={team} change={setTeam} notes={notes} />}
      {slot(Slot.composer)}
      {stream && currentRun.current ?
        <GuidanceComposer key={currentRun.current} id={currentRun.current} request={request}>{stopButton}</GuidanceComposer> :
      <form className="composer" onSubmit={e => { e.preventDefault(); if (!busy && draft.trim()) void run(submit); }}>
        <textarea ref={composer} placeholder={t('ask')} disabled={busy} maxLength={16000} value={draft}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }} onChange={e => edit(e.target.value)} />
        <div className="tools"><small>{t('hint')}</small>
        {stream ? stopButton
          : <button disabled={busy || !draft.trim()}><ArrowUp />{t('send')}</button>}</div>
      </form>}
    </main>
    {agent && <Console openTab={openTab} openPlugins={() => openPlugins.current?.()} onTaskActivity={setTaskActive} managed={!!owner} request={request} visible={panel} disabled={busy} close={() => dock(false)}
      reference={path => {
        if (busy) return;
        edit(value => value + (value ? ' ' : '') + '@' + JSON.stringify(path) + ' ');
        if (compact()) dock(false);
        composer.current?.focus();
      }}
      view={next => run(async () => { await refresh(); await open(next); })} />}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
