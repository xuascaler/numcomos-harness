import './style.css';
import './studio.css';
import './enterprise.css';

import { FolderOpen, LogOut, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { Extension, type ExtensionItem, type Guidance, Route, type Specialist } from '../contract';
import type { EnterpriseHost, RendererActions, StartRenderer } from '../renderer';
import { Slot, Tab } from '../uiPlugins';
import { Center } from './Center';
import { Collaboration, type Note } from './Collaboration';
import { Console } from './Console';
import { Extensions } from './Extensions';
import { GuidanceLog } from './Guidance';
import { discardOtherAccount, forget } from './submission';
import { PluginManager, PluginSlot, WelcomeTitle } from './UiPlugins';
import { useUiPlugins } from './useUiPlugins';
import { useVisibleRevision } from './visibility';

const en = {
  workspace: 'Workspace', connecting: 'Connecting to your runtime…', admin: 'Open admin console',
  chat: 'Go to chat', sso: 'Enterprise SSO', token: 'Access token', login: 'Connect', logout: 'Sign out',
  error: 'Request failed. Check your connection and try again.', auth: 'Invalid access token', close: 'Close',
};
const zh: typeof en = {
  workspace: '工作台', connecting: '正在连接你的运行环境…', admin: '进入管理后台',
  chat: '返回对话', sso: '企业单点登录', token: '访问令牌', login: '连接', logout: '退出',
  error: '请求失败，请检查连接后重试。', auth: '访问令牌无效', close: '关闭',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const brand = <strong><img src="/logo.png" alt="" /> LobsterAI</strong>;
const styles = <link rel="stylesheet" href="/app.css" />;

function App({ start, root }: { start: StartRenderer; root: ShadowRoot }) {
  const [taskActive, setTaskActive] = useState(false);
  const [panel, setPanel] = useState(false);
  useEffect(() => {
    root.host.toggleAttribute('data-panel', panel);
    if (!panel) return;
    function close(event: KeyboardEvent) {
      if (event.key === 'Escape' && !root.querySelector('dialog[open]')) setPanel(false);
    }
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [panel, root]);
  const [active, setActive] = useState(false);
  const [slots, setSlots] = useState<Partial<Record<Slot | ExtensionItem['kind'], ShadowRoot | null>>>({});
  const renderer = useRef<RendererActions | null>(null);
  const selected = useRef<Specialist[]>([]);
  const [token, setToken] = useState('');
  const [connected, connect] = useState(false);
  const [agent, enable] = useState(false);
  const [dashboard, setDashboard] = useState(false);
  const [managed, setManaged] = useState(false);
  const [sso, setSso] = useState(false);
  const [owner, setOwner] = useState('');
  const [error, warn] = useState('');
  const [busy, wait] = useState(false);
  const [team, setTeam] = useState<Specialist[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [guidance, setGuidance] = useState<Guidance[]>([]);

  async function run(action: () => Promise<void>) {
    wait(true);
    warn('');
    try { await action(); } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        warn(t(e instanceof Response && e.status === 401 ? 'auth' : 'error'));
      }
    } finally { wait(false); }
  }

  const client = useCallback(async (account: string, path: string, init?: RequestInit) => {
    if (!path.startsWith('/api/') && !path.startsWith('/v1/')) throw new Error();
    const headers = new Headers(init?.headers);
    if (account) headers.set('X-Lobster-Account', account);
    if (token.trim()) headers.set('Authorization', 'Bearer ' + token.trim());
    headers.set('X-Lobster', '1');
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const res = await fetch(path, { ...init, headers, mode: 'same-origin', redirect: 'error' });
    if (!res.ok) throw res;
    return res;
  }, [token]);
  const request = useCallback((path: string, init?: RequestInit) => client(owner, path, init), [client, owner]);

  function open(tab: Tab) {
    setPanel(true);
    openTab.current?.(tab);
  }
  async function launch(account = owner) {
    const scoped: EnterpriseHost['request'] = (path, init) => client(account, path, init);
    const info = await (await scoped(Route.agent)).json();
    enable(info.enabled);
    renderer.current = await start({
      request: scoped, scope: info.scope, model: info.model, agent: info.enabled, team: () => selected.current,
      open, slot: (name, node) => setSlots(previous => ({ ...previous, [name]: node })),
      progress(event) {
        setActive(event.active);
        if (event.run) { setNotes([]); setGuidance([]); }
        if (event.specialist) {
          const note: Note = JSON.parse(event.specialist);
          setNotes(items => [...items, note]);
        }
        if (event.guidance) setGuidance(items => [...items, event.guidance!]);
      },
    });
    connect(true);
    root.host.setAttribute('data-connected', '');
  }
  async function enter(adminOnly: boolean) {
    const identity = await (await request(Route.identity)).json();
    setOwner(identity.owner);
    if (adminOnly && identity.admin) {
      discardOtherAccount(identity.owner);
      setDashboard(true);
    }
    else await launch(identity.owner);
  }
  useEffect(() => {
    let disposed = false;
    void fetch(Route.auth).then(async response => {
      if (!response.ok) return;
      const status = await response.json();
      if (disposed || status.managed === false) return;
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
      if (root.querySelector('dialog.center[open][data-renew], dialog.center[open] fieldset:disabled')) return;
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
  }, [owner, connected, token, dashboard, visible, root]);

  const { appearance } = plugins.layout;
  useEffect(() => {
    const target = document.documentElement.dataset;
    target.serverPalette = appearance.palette;
    target.serverWidth = appearance.width;
    target.serverDensity = appearance.density;
    target.serverWelcome = String(!!appearance.welcome);
  }, [appearance]);

  async function logout() {
    forget();
    if (owner && !token) await request(Route.logout, { method: 'POST' });
    location.reload();
  }
  if (dashboard && !connected) return <main className="enterprise standalone">
    <div>{brand}<PluginManager state={plugins} managed standalone /><button disabled={busy} onClick={() => run(() => launch())}>{t('chat')}</button>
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
      await launch();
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

  const layout = { 'data-palette': appearance.palette, 'data-density': appearance.density, 'data-width': appearance.width };
  function insert(text: string) {
    renderer.current?.insert(text);
    setPanel(false);
  }
  return <div className="studio server-controls" {...layout}>
    <div className="tools server-bar">
      {brand}
      {owner && <Center request={request} disabled={busy} />}
      {agent && <button title={t('workspace')} aria-expanded={panel} onClick={() => setPanel(!panel)}>
        <FolderOpen />{t('workspace')}</button>}
      <PluginManager state={plugins} managed={!!owner} opener={openPlugins} />
      <button title={t('logout')} aria-label={t('logout')} disabled={busy} onClick={() => run(logout)}><LogOut /></button>
    </div>
    {error && <div role="alert"><em>{error}</em><button onClick={() => warn('')} aria-label={t('close')}><X /></button></div>}
    {agent && <Console openTab={openTab} openPlugins={() => openPlugins.current?.()} onTaskActivity={setTaskActive}
      managed={!!owner} request={request} visible={panel} disabled={busy} close={() => setPanel(false)}
      reference={path => insert('@' + JSON.stringify(path) + ' ')}
      view={id => run(async () => { await renderer.current?.view(id); setPanel(false); })} />}
    {Object.entries(slots).map(([position, node]) => node && createPortal(<>{styles}
      <div className="studio server-slot" {...layout}>
        {position === Slot.welcome && appearance.welcome && <WelcomeTitle text={appearance.welcome} fallback="" />}
        {position === Slot.composer && agent && <>
          <GuidanceLog items={guidance} />
          <Collaboration taskActive={taskActive} request={request} busy={busy || active} active={active} team={team}
            change={value => { selected.current = value; setTeam(value); }} notes={notes} />
        </>}
        {position === Extension.skill || position === Extension.mcp
          ? <Extensions section={position} managed={!!owner} request={request} disabled={busy}
            changed={() => renderer.current?.extensionsChanged()} openPlugins={() => openPlugins.current?.()} />
          : <PluginSlot slot={position as Slot} state={plugins} open={agent ? open : undefined}
            insert={busy ? undefined : insert} available={16000} />}
      </div>
    </>, node, position))}
  </div>;
}

export function mount(start: StartRenderer) {
  const container = document.createElement('div');
  container.id = 'enterprise-controls';
  document.body.prepend(container);
  const root = container.attachShadow({ mode: 'open' });
  createRoot(root).render(<>{styles}<App start={start} root={root} /></>);
}
