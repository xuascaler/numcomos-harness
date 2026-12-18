import './style.css';
import './studio.css';
import './enterprise.css';

import { createRoot } from 'react-dom/client';

import { ManagedWeb as M } from '../../../src/shared/localWeb/managed';
import { Center } from './Center';
import { PluginManager } from './UiPlugins';
import { useUiPlugins } from './useUiPlugins';
import { useVisibleRevision } from './visibility';

const root = document.getElementById('root')!;
const owner = root.dataset.owner!;
const admin = root.dataset.admin === 'true';
const zh = { title: '企业管理中心', skills: '共享技能', back: '返回工作区', logout: '退出登录' };
const en = { title: 'Enterprise administration', skills: 'Shared skills', back: 'Back to workspace', logout: 'Sign out' };
const t = (key: keyof typeof zh) => (navigator.language.startsWith('zh') ? zh : en)[key];

async function request(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set(M.Account, owner);
  headers.set('X-Lobster', '1');
  headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { ...init, mode: 'same-origin', redirect: 'error', headers });
  if (response.status === 401) location.replace(M.Login + '?next=' + encodeURIComponent(M.Center));
  if (!response.ok) throw response;
  return response;
}

function Management() {
  const plugins = useUiPlugins(request, admin, useVisibleRevision(), false);
  return <main className="enterprise standalone">
    <div><strong>{t(admin ? 'title' : 'skills')} · {owner}</strong>
      {admin && <PluginManager state={plugins} managed standalone />}
      <a href="/">{t('back')}</a>
      <form action={M.Logout} method="post"><input name="account" value={owner} type="hidden" /><button>{t('logout')}</button></form>
    </div>
    <Center request={request} standalone disabled={false} member={!admin} />
  </main>;
}
createRoot(root).render(<Management />);
