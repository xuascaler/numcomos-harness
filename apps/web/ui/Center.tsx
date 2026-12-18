import { useEffect, useRef, useState } from 'react';

import { type Account, Management as Op, Route, type Skill } from '../contract';
import MediaPanel from './MediaPanel';
import { Operations } from './Operations';

const en = {
  ops: 'Enterprise admin',
  media: 'Media studio',
  title: 'Management center', users: 'Users', skills: 'Shared Skills', close: 'Close', refresh: 'Refresh',
  empty: 'No published skills', label: 'Display name', enabled: 'Enabled', admin: 'Administrator',
  subject: 'OIDC subject (sub)', save: 'Save', rotate: 'Issue new token', revoke: 'Revoke access',
  confirm: 'This can invalidate credentials or change access immediately. Continue?',
  once: 'Copy this token now. It is shown only once.', spare: 'Reserved', off: 'Disabled',
  active: 'Online', last: 'Last seen', never: 'Never connected', publish: 'Publish version',
  slug: 'Skill ID', version: 'Version', content: 'Markdown instructions', install: 'Use this version',
  remove: 'Uninstall', retire: 'Withdraw for everyone', retired: 'Withdrawn', search: 'Search skills',
  note: 'Installed instructions apply to new chat turns and scheduled runs. One version per skill.',
  error: 'Check your input, permissions and installation limits.', duplicate: 'Subject or version already exists.',
  saved: 'Saved', token: 'Token active', installed: 'Installed', reserved: 'Assign a reserved account by setting its name and enabling it. Then issue a token or bind an SSO identity.',
};
const zh: typeof en = {
  ops: '企业运维',
  media: '媒体生成',
  title: '管理中心', users: '用户管理', skills: '共享 Skills', close: '关闭', refresh: '刷新',
  empty: '暂无已发布的技能', label: '显示名称', enabled: '启用', admin: '管理员',
  subject: '企业身份标识（sub）', save: '保存', rotate: '签发新令牌', revoke: '撤销令牌与会话',
  confirm: '此操作可能立即改变访问权限或使原凭据失效，确定继续？',
  once: '请立即复制令牌，仅显示一次。', spare: '预留', off: '已停用',
  active: '在线', last: '上次访问', never: '尚未访问', publish: '发布版本',
  slug: '技能标识', version: '版本号', content: 'Markdown 指令', install: '使用此版本',
  remove: '卸载', retire: '全员下架', retired: '已下架', search: '搜索技能',
  note: '已安装的指令用于后续对话轮次和定时任务，每个技能只能启用一个版本。',
  error: '请检查输入、权限和安装数量或长度限制。', duplicate: '身份标识或版本已存在。',
  saved: '已保存', token: '有令牌', installed: '已安装', reserved: '为预留账号填写名称并启用，再签发令牌或绑定企业身份。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
type Identity = { owner: string; admin: boolean; issuer?: string };
type Props = { request: (path: string, init?: RequestInit) => Promise<Response>; disabled: boolean; standalone?: boolean };

export function Center({ request, disabled, standalone, member }: Props & { member?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [me, identify] = useState<Identity>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const isAdmin = standalone ? !member : !!me?.admin;
  const [ops, manage] = useState(!!standalone && !member);
  const [media, setMedia] = useState(false);
  const [users, tab] = useState(false);
  const [filter, search] = useState('');
  const [message, show] = useState('');
  const [busy, wait] = useState(false);
  const [renew, relogin] = useState(false);
  const [revision, update] = useState(0);
  async function load(accountsTab: boolean, payload?: object) {
    setMedia(false);
    manage(false);
    wait(true);
    show('');
    const path = accountsTab ? Route.users : Route.skills;
    try {
      if (payload) {
        const result = await (await request(path, { method: 'POST', body: JSON.stringify(payload) })).json();
        const self = 'owner' in payload && payload.owner === me?.owner;
        if (self) relogin(true);
        show(result.token ? t('once') + ' ' + result.token : t('saved'));
        if (self) return;
      }
      identify(await (await request(Route.identity)).json());
      const data = await (await request(path)).json();
      if (accountsTab) setAccounts(data);
      else setSkills(data);
      tab(accountsTab);
      update(n => n + 1);
    } catch (e) {
      show(previous => previous || t(e instanceof Response && e.status === 409 ? 'duplicate' : 'error'));
    } finally { wait(false); }
  }
  useEffect(() => {
    if (!member) return;
    let active = true;
    void request(Route.skills).then(res => res.json()).then(result => {
      if (active) setSkills(result);
    }).catch(() => { if (active) show(t('error')); });
    return () => { active = false; };
  }, [member, request]);
  return <>
    {!standalone && <button disabled={disabled} onClick={() => {
      dialog.current?.showModal();
      void load(false);
    }}>{t('title')}</button>}
    <dialog data-renew={renew || undefined} open={standalone || undefined} className={ops ? 'center enterprise' : 'center'} ref={dialog} onCancel={event => { if (busy) event.preventDefault(); }}
      onClose={() => { manage(false); if (renew) location.reload(); show(''); setAccounts([]); setSkills([]); tab(false); }}>
      <fieldset disabled={busy}>
        {(!standalone || renew) && <button className="end" onClick={() => standalone ? location.reload() : dialog.current?.close()}>{t('close')}</button>}
        {isAdmin && <button disabled={renew} aria-current={ops && !media} onClick={() => {
          show(''); manage(true); setMedia(false);
        }}>{t('ops')}</button>}
        {standalone && isAdmin && <button disabled={renew} aria-current={media} onClick={() => {
          show(''); manage(true); setMedia(true);
        }}>{t('media')}</button>}
        <button disabled={renew} aria-current={!ops && !users} onClick={() => load(false)}>{t('skills')}</button>
        {isAdmin && <button disabled={renew} aria-current={!ops && users} onClick={() => load(true)}>{t('users')}</button>}
        {!ops && <button disabled={renew} onClick={() => load(users)}>{t('refresh')}</button>}
        <p role="status">{message}</p>
        {renew ? null : media && isAdmin ? <MediaPanel request={request} zh={navigator.language.startsWith('zh')} /> :
          ops && isAdmin ? <Operations request={request} /> : users ? <>
          <small>{t('reserved')} {me?.issuer}</small>
          {accounts.map(a => <details key={a.owner + revision}>
            <summary>{a.label ?? t('spare')} · {a.owner} {a.admin && t('admin')} · {!a.enabled ? t('off') :
              !a.seen ? t('never') : Date.now() - Date.parse(a.seen) < 120000 ? t('active') :
                t('last') + ' ' + new Date(a.seen).toLocaleString()} {a.token && t('token')}</summary>
            {(a.owner !== me?.owner || a.token) && <form onSubmit={e => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              if (confirm(t('confirm'))) void load(true, { owner: a.owner, action: Op.save, label: f.get('label'),
                subject: f.get('subject') ?? '', enabled: a.owner === me?.owner || f.has('enabled'), admin: a.owner === me?.owner || f.has('admin') });
            }}>
              <label>{t('label')}<input name="label" required maxLength={80} defaultValue={a.label ?? ''} /></label>
              {me?.issuer && <label>{t('subject')}<input name="subject" maxLength={255}
                defaultValue={a.issuer === me.issuer ? a.subject ?? '' : ''} /></label>}
              {a.owner !== me?.owner && <><label><input type="checkbox" name="enabled" defaultChecked={a.enabled} />{t('enabled')}</label>
              <label><input type="checkbox" name="admin" defaultChecked={a.admin} />{t('admin')}</label></>}
              <button>{t('save')}</button>
            </form>}
            {a.enabled && <button onClick={() => confirm(t('confirm')) &&
              load(true, { owner: a.owner, action: Op.rotate })}>{t('rotate')}</button>}
            {a.enabled && a.owner !== me?.owner && <button onClick={() => confirm(t('confirm')) &&
              load(true, { owner: a.owner, action: Op.revoke })}>{t('revoke')}</button>}
          </details>)}
        </> : <>
          <small>{t('note')}</small>
          {me?.admin && <details key={revision}><summary>{t('publish')}</summary>
            <form onSubmit={e => {
              e.preventDefault();
              void load(false, { action: Op.publish, ...Object.fromEntries(new FormData(e.currentTarget)) });
            }}>
              <label>{t('slug')}<input name="slug" pattern="[a-z][a-z0-9\-]{0,47}" placeholder="weekly-report" required /></label>
              <label>{t('version')}<input name="version" placeholder="1.0.0" required /></label>
              <label>{t('content')}<textarea name="content" rows={7} maxLength={8192} required /></label>
              <button>{t('publish')}</button>
            </form>
          </details>}
          <input placeholder={t('search')} value={filter} onChange={e => search(e.target.value)} />
          {!skills.length && !busy && t('empty')}
          {skills.filter(s => (s.slug + ' ' + s.content).toLowerCase().includes(filter.toLowerCase()))
            .map(({ slug, version, content, installed, publisher, retired }) =>
              <details key={slug + version}>
                <summary>{slug} · {version} · {publisher} {installed && t('installed')} {retired && t('retired')}</summary>
                <article>{content}</article>
                {!retired && <button onClick={() => load(false, {
                  action: installed ? Op.remove : Op.install, slug, version,
                })}>{t(installed ? 'remove' : 'install')}</button>}
                {!retired && me?.admin && <button onClick={() => confirm(t('confirm')) &&
                  load(false, { action: Op.retire, slug, version })}>{t('retire')}</button>}
              </details>)}
        </>}
      </fieldset>
    </dialog>
  </>;
}
