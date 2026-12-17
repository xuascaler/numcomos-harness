import { useCallback, useEffect, useState } from 'react';

import { Extension, ExtensionAction as Action, type ExtensionItem, Management, Route, type Skill } from '../contract';

const en = {
  plugins: 'UI plugins', mcp: 'MCP marketplace', skill: 'Install Skills', installed: 'Installed', all: 'All', refresh: 'Refresh',
  search: 'Search by name, description or tool', fixed: 'Managed', tools: 'Approved tools',
  install: 'Install', remove: 'Uninstall', enable: 'Enable', disable: 'Disable', update: 'Update',
  active: 'Enabled', inactive: 'Disabled', changed: 'Review new permissions', shared: 'Shared', personal: 'Personal',
  empty: 'No matching extensions', none: 'No optional servers. Ask the administrator to configure the MCP marketplace.',
  confirm: 'Confirm this change?', busy: 'A task is active or this item has changed. Refresh and retry.',
  error: 'Could not complete the operation. Check permissions, file format and service availability.',
  saved: 'Changes saved', preview: 'Preview and install', name: 'Skill ID', version: 'Version', cancel: 'Cancel',
  import: 'Import SKILL.md or ZIP', hint: 'Only trusted Markdown instructions. Enabled Skills apply to future chats and scheduled runs.',
  zip: 'Up to 8,192 characters. ZIP archives may contain only one SKILL.md. No scripts are executed.',
  switch: 'Switch version', conflict: 'Choose a different version to replace this Skill.', failed: 'Shared Skills unavailable',
};
const zh: typeof en = {
  plugins: '界面插件', mcp: 'MCP 市场', skill: 'Skills 安装中心', installed: '已安装', all: '全部', refresh: '刷新',
  search: '按名称、简介或工具搜索', fixed: '管理员预置', tools: '授权工具',
  install: '安装', remove: '卸载', enable: '启用', disable: '停用', update: '更新',
  active: '已启用', inactive: '已停用', changed: '需确认新权限', shared: '共享', personal: '个人',
  empty: '没有匹配的扩展', none: '暂无可选服务，请联系管理员配置 MCP 市场。',
  confirm: '确认执行此操作？', busy: '有任务正在运行或配置已变化，请刷新后重试。',
  error: '操作失败，请检查权限、文件格式和服务状态。',
  saved: '变更已保存', preview: '预览并安装', name: '技能标识', version: '版本号', cancel: '取消',
  import: '导入 SKILL.md 或 ZIP', hint: '请只安装可信的 Markdown 指令。启用的技能会应用于后续对话和定时任务。',
  zip: '最多 8192 个字符，ZIP 内只能包含一份 SKILL.md，不执行脚本。',
  switch: '切换版本', conflict: '请更换版本号后再替换此技能。', failed: '暂时无法加载共享技能',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
type Props = { openPlugins: () => void; request: (url: string, init?: RequestInit) => Promise<Response>; managed: boolean; disabled: boolean };
type Preview = { name?: string; version?: string; content: string; digest: string };
export function Extensions({ request, managed, disabled, openPlugins, section, changed }:
  Props & { section?: ExtensionItem['kind']; changed?: () => void }) {
  const [kind, select] = useState<ExtensionItem['kind']>(section ?? Extension.mcp);
  const [items, setItems] = useState<ExtensionItem[]>([]);
  const [shared, setShared] = useState<Skill[]>([]);
  const [offline, warn] = useState(false);
  const [only, filter] = useState(false);
  const [query, search] = useState('');
  const [busy, wait] = useState(false);
  const [message, report] = useState('');
  const [draft, preview] = useState<Preview>();
  const load = useCallback(async () => {
    setItems(await (await request(Route.extensions)).json());
    if (managed) {
      try { setShared(await (await request(Route.skills)).json()); warn(false); }
      catch { setShared([]); warn(true); }
    }
  }, [request,managed]);
  useEffect(() => {
    wait(true);
    void load().catch(() => report(t('error'))).finally(() => wait(false));
  }, [load]);
  async function run(work: () => Promise<void>) {
    wait(true);
    report('');
    try { await work(); } catch (error) {
      report(t(error instanceof Response && error.status === 409 ? 'busy' : 'error'));
    } finally { wait(false); }
  }
  function apply(name: string, payload: object, path: string = Route.extensions) {
    if (!confirm(name + '\n' + t('confirm'))) return;
    void run(async () => {
      await request(path, { method: 'POST', body: JSON.stringify(payload) });
      changed?.();
      preview(undefined);
      await load();
      report(t('saved'));
    });
  }
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const skills = kind === Extension.skill;
  const local = items.filter(i => i.kind === kind && (!only || i.installed) &&
    matches([i.name,i.description,i.content,...(i.tools ?? [])].join(' ')));
  const releases = skills ? shared.filter(s => !s.retired && (!only || s.installed) && matches(s.slug + ' ' + s.content)) : [];
  return <fieldset className="extensions" disabled={busy}>
    {!section && <div className="tools">{Object.values(Extension).map(key =>
      <button key={key} aria-current={kind === key} onClick={() => {
        select(key); search(''); filter(false); report('');
      }}>{t(key)}</button>)}<button onClick={openPlugins}>{t('plugins')}</button></div>}
    <input type="search" placeholder={t('search')} value={query} onChange={e => search(e.target.value)} />
    <div className="tools">
      <button aria-current={!only} onClick={() => filter(false)}>{t('all')}</button>
      <button aria-current={only} onClick={() => filter(true)}>{t('installed')}</button>
      <button onClick={() => run(load)}>{t('refresh')}</button>
    </div>
    <div role="status">{message}</div>
    {skills && <>
      <small>{t('hint')}</small>
      <label className="drop">{t('import')}<input type="file" accept=".md,.zip" disabled={disabled} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        preview(undefined);
        if (file) void run(async () => {
          if (file.size > 65536) throw new RangeError();
          const result = await (await request(Route.skillPreview, {
            method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
          })).json();
          preview(result);
        });
      }} /></label>
      <small>{t('zip')}</small>
      {draft && <form key={draft.digest} onSubmit={e => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const name = String(form.get('name')), version = String(form.get('version'));
        const old = items.find(i => i.kind === Extension.skill && i.name === name);
        if (old && old.version === version && old.content !== draft.content) return report(t('conflict'));
        apply(name + ' · ' + (old ? old.version + ' → ' : '') + version, {
          kind, name, version, content: draft.content, revision: old?.revision ?? '', action: Action.install,
        });
      }}>
        <b>{t('preview')}</b>
        <label>{t('name')}<input name="name" required pattern="[a-z][a-z0-9\-]{0,47}" defaultValue={draft.name} placeholder="weekly-report" /></label>
        <label>{t('version')}<input name="version" required pattern="[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}" defaultValue={draft.version ?? '1.0.0'} /></label>
        <pre>{draft.content}</pre><small>SHA-256 · {draft.digest}</small>
        <div><button disabled={disabled}>{t('install')}</button><button type="button" onClick={() => preview(undefined)}>{t('cancel')}</button></div>
      </form>}
      {offline && <em>{t('failed')}</em>}
    </>}
    {!skills && !items.some(i => i.kind === kind && !i.fixed) && <small>{t('none')}</small>}
    {local.map(item => {
      const { name, version, revision, enabled, installed, outdated, fixed } = item;
      const button = (action: typeof Action[keyof typeof Action]) =>
        <button disabled={disabled} onClick={() => apply(name, { kind, name, action, revision })}>
          {t(outdated && action === Action.install ? 'update' : action)}</button>;
      return <details key={kind + '/' + name}>
        <summary>{name} · {version || item.transport} {skills && t('personal')}
          <small> {fixed ? t('fixed') : outdated ? t('changed') : installed ? t(enabled ? 'active' : 'inactive') : ''}</small>
        </summary>
        {item.description && <div>{item.description}</div>}
        {item.tools && <small>{item.transport} · {t('tools')} · {item.tools.join(', ')}</small>}
        {item.content && <pre>{item.content}</pre>}
        {!fixed && <div className="tools">
          {button(!installed || outdated ? Action.install : enabled ? Action.disable : Action.enable)}
          {installed && button(Action.remove)}
        </div>}
      </details>;
    })}
    {releases.map(s => <details key={'shared/' + s.slug + '/' + s.version}>
      <summary>{s.slug} · {s.version} · {t('shared')} {s.installed && t('installed')}</summary>
      <small>{s.publisher} · SHA-256 · {s.digest}</small>
      <pre>{s.content}</pre>
      <button disabled={disabled} onClick={() => apply(s.slug + ' · ' + s.version, {
        action: s.installed ? Management.remove : Management.install, slug: s.slug, version: s.version,
      },Route.skills)}>{t(s.installed ? 'remove' : shared.some(i => i.slug === s.slug && i.installed) ? 'switch' : 'install')}</button>
    </details>)}
    {!busy && !local.length && !releases.length && <small>{t('empty')}</small>}
  </fieldset>;
}
