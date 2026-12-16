import './plugins.css';

import { ArrowUpRight, Plus, Puzzle, X } from 'lucide-react';
import { Component, type ReactNode, type Ref, useCallback, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Density, type Label, type Manifest, manifestLimit, newer, Palette, PluginAction as Action, pluginLimit, Signal, Slot, Tab, validManifest, Widget, Width } from '../uiPlugins';
import { download } from './download';
import { PluginDesigner } from './PluginDesigner';
import { Feedback, HealthPanel } from './PluginHealth';
import { type Modify, ReleaseTools, StageButton } from './PluginReleases';
import type { PluginState } from './useUiPlugins';

const en = {
  bytes: 'Bytes', size: 'Manifest exceeds 16 KiB. Shorten the text or remove widgets.',
  auto: 'Auto rollback enabled', broken: 'Plugin widget unavailable',
  stage: 'Start rollout', audience: 'Adjust audience', promote: 'Release to everyone', withdraw: 'Withdraw rollout', restore: 'Make stable',
  managed: 'Release to selected accounts or the entire organization.', stable: 'Stable', pending: 'Not yet released to everyone',
  rolling: 'Finish or withdraw the active rollout first.', clear: 'This removes all retained versions.',
  restricted: 'Only accounts in this audience will use the trial version.', pins: 'Additional accounts',
  invalidAudience: 'Check the audience and account status, then retry.',
  plugins: 'UI plugins', close: 'Close', revision: 'Revision', refresh: 'Refresh', loading: 'Loading…',
  offline: 'Sync failed. Retrying automatically.', global: 'Changes apply to everyone in this deployment.',
  personal: 'Changes apply to all sessions on this server.', read: 'Your administrator manages these plugins.',
  empty: 'No UI plugins installed.', sample: 'Load example', import: 'Import JSON', export: 'Export',
  enable: 'Enable', disable: 'Disable', remove: 'Uninstall', rollback: 'Roll back to', edit: 'Edit and upgrade',
  enabled: 'Enabled', disabled: 'Disabled', publish: 'Publish', upgrade: 'Update', manifest: 'Plugin manifest',
  cancel: 'Cancel', new: 'Install a plugin', saved: 'Changes applied', error: 'Operation failed. Check permissions and retry.',
  confirm: 'Apply this change?', discard: 'Replace the current draft?', invalid: 'Invalid manifest. Check the JSON, supported fields and size.',
  conflict: 'Plugins changed. Review the current list before retrying.', higher: 'Use a version higher than all previous releases.',
  limit: 'Plugin limit reached.', help: 'JSON up to 16 KiB. Prompt shortcuts insert text for review. Later installations take precedence for each appearance setting.',
  sidebar: 'Sidebar', banner: 'Banner', welcome: 'Welcome', composer: 'Composer', insert: 'Insert draft', open: 'Open workspace',
  appearance: 'Appearance', original: 'Original', blue: 'Blue', teal: 'Teal', plum: 'Plum', compact: 'Compact', wide: 'Wide', normal: 'Normal',
  palette: 'Color', density: 'Spacing', width: 'Chat width', inherit: 'Inherit', heading: 'Welcome title',
  themeName: 'Workspace theme', version: 'Version', preview: 'Preview', details: 'Manifest JSON',
  stale: 'The plugin list changed while you were editing.', review: 'Use current revision',
};
const zh: typeof en = {
  bytes: '字节', size: '插件清单超过 16 KiB，请缩短文本或减少组件。',
  auto: '已开启自动回滚', broken: '插件组件暂不可用',
  stage: '开始灰度', audience: '调整灰度范围', promote: '全量发布', withdraw: '撤回灰度', restore: '设为稳定版',
  managed: '可按账号或比例灰度发布，也可以直接全量发布。', stable: '稳定版', pending: '未全量发布',
  rolling: '请先全量发布或撤回正在灰度的版本。', clear: '卸载会删除该插件的全部历史版本。',
  restricted: '灰度版仅对选定范围的账号生效。', pins: '额外指定账号',
  invalidAudience: '请核对灰度范围和账号启用状态后重试。',
  plugins: '界面插件', close: '关闭', revision: '配置版本', refresh: '刷新', loading: '加载中…',
  offline: '同步失败，正在自动重试。', global: '发布后对本企业所有用户生效。', personal: '变更对本服务的所有会话生效。', read: '界面插件由企业管理员管理。',
  empty: '尚未安装界面插件。', sample: '载入示例', import: '导入 JSON', export: '导出',
  enable: '启用', disable: '停用', remove: '卸载', rollback: '回滚到', edit: '编辑升级',
  enabled: '已启用', disabled: '已停用', publish: '发布', upgrade: '更新', manifest: '插件清单',
  cancel: '取消', new: '安装插件', saved: '变更已生效', error: '操作失败，请检查权限后重试。',
  confirm: '确认应用这项变更？', discard: '替换正在编辑的内容？', invalid: '插件清单无效，请检查 JSON、支持的字段和大小。',
  conflict: '插件列表已变化，请核对后重试。', higher: '请使用高于所有已发布版本的版本号。',
  limit: '已达到插件数量上限。', help: 'JSON 上限为 16 KiB。提示词只填入草稿，发送前可修改。外观设置冲突时，后安装的插件优先。',
  sidebar: '侧栏', banner: '公告栏', welcome: '欢迎区', composer: '输入区', insert: '插入草稿', open: '打开工作台',
  appearance: '外观', original: '默认', blue: '海蓝', teal: '青绿', plum: '梅紫', compact: '紧凑', wide: '宽屏', normal: '常规',
  palette: '配色', density: '间距', width: '内容宽度', inherit: '继承', heading: '欢迎标题',
  themeName: '工作台主题', version: '版本号', preview: '预览', details: '清单 JSON',
  stale: '编辑期间插件列表有变化。', review: '使用当前配置版本',
};
const chinese = navigator.language.startsWith('zh');
const t = (key: keyof typeof en) => (chinese ? zh : en)[key];
const label = (text: Label) => typeof text === 'string' ? text : chinese ? text.zh : text.en;

const example: Manifest = {
  apiVersion: 1, id: 'team-desk', version: '1.0.0', name: { zh: '团队工作台', en: 'Team desk' },
  appearance: { palette: Palette.teal, density: Density.compact, width: Width.wide, welcome: { zh: '今天想完成什么？', en: 'What’s on your agenda?' } },
  widgets: [
    { slot: Slot.sidebar, type: Widget.open, label: { zh: '查看执行记录', en: 'View runs' }, target: Tab.runs },
    { slot: Slot.welcome, type: Widget.note, label: { zh: '试试下方的周报模板', en: 'Try the weekly report template below' } },
    { slot: Slot.composer, type: Widget.prompt, label: { zh: '周报模板', en: 'Weekly report' },
      text: { zh: '请将以下内容整理成周报，列出进展、风险与下周计划。\n', en: 'Draft a weekly report with progress, risks and next steps from these notes.\n' } },
  ],
};

function parseManifest(source: string) {
  try {
    const data = JSON.parse(source);
    if (validManifest(data)) return data;
  } catch { /* A draft may be incomplete. */ }
}

function nextVersion(m: Manifest) {
  const parts = m.version.split('.').map(Number);
  for (let i = 2; i >= 0; i--) {
    if (parts[i] < 999999) {
      parts[i]++;
      return { ...m, version: parts.join('.') };
    }
    parts[i] = 0;
  }
  return m;
}

const options = { palette: Palette, density: Density, width: Width };
function AppearanceEditor({ manifest, change }: { manifest: Manifest; change: (value: Manifest) => void }) {
  const appearance = manifest.appearance ?? {};
  const welcome = appearance.welcome;
  function patch(key: keyof typeof appearance, value: Label) {
    const next = { ...appearance, [key]: value };
    if (typeof value === 'string' && !value.trim()) delete next[key];
    if (!Object.keys(next).length && !manifest.widgets) next.palette = Palette.original;
    change({ ...manifest, appearance: Object.keys(next).length ? next : undefined });
  }
  return <div className="appearance-editor">
    {(Object.keys(options) as (keyof typeof options)[]).map(key => <label key={key}>{t(key)}
      <select value={appearance[key] ?? ''} onChange={e => patch(key, e.target.value)}>
        <option value="">{t('inherit')}</option>
        {Object.values(options[key]).map(value => <option key={value} value={value}>{t(value)}</option>)}
      </select></label>)}
    <label>{t('heading')}<input value={welcome ? label(welcome) : ''} maxLength={100} placeholder={t('inherit')}
      onChange={e => {
        const text = e.target.value;
        patch('welcome', typeof welcome === 'object' && text ? { ...welcome, [chinese ? 'zh' : 'en']: text } : text);
      }} /></label>
  </div>;
}

export function PluginManager({ state, managed, standalone, opener }: {
  state: PluginState; managed: boolean; standalone?: boolean; opener?: Ref<() => void>;
}) {
  const { snapshot, offline, update, refresh, request } = state;
  const modal = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [draft, edit] = useState<{ text: string; revision: number; design?: Manifest }>();
  const [opened, setOpened] = useState(false);
  const [busy, wait] = useState(false);
  const [message, report] = useState('');
  const open = useCallback(() => {
    refresh();
    modal.current?.showModal();
    setOpened(true);
  }, [refresh]);
  useImperativeHandle(opener, () => open, [open]);
  const manifest = draft?.design ?? (draft && parseManifest(draft.text));
  const design = (value: Manifest) => {
    if (draft) edit({ ...draft, design: value, text: JSON.stringify(value, null, 2) });
  };
  const current = snapshot?.items.find(p => p.manifest.id === manifest?.id);
  const stale = draft && draft.revision !== snapshot?.revision;
  const size = manifest ? new TextEncoder().encode(JSON.stringify(manifest)).length : 0;
  const issue = size > manifestLimit ? t('size') : !manifest || !validManifest(manifest) ? t('invalid') : current?.rollout ? t('rolling')
    : current ? !newer(manifest.version, current.latestVersion ?? current.manifest.version) && t('higher')
    : snapshot && snapshot.items.length >= pluginLimit && t('limit');
  function start(text: string) {
    if (!snapshot || (draft?.text && !confirm(t('discard')))) return;
    edit({ text, revision: snapshot.revision });
    report('');
  }
  const change: Modify = async (action, item, options) => {
    const audience = options?.audience;
    const uploading = action === Action.publish || (action === Action.stage && !options?.historical);
    const versioned = action === Action.restore || action === Action.promote || action === Action.withdraw
      || action === Action.audience || action === Action.stage;
    const scope = audience ? t('restricted') + ' ' + audience.percent + '% · ' + t('pins') + ' ' + audience.accounts.length
        + (audience.policy?.autoRollback ? '\n' + t('auto') + ' · ≥ ' + audience.policy.minimum + ' · ≥ ' + audience.policy.failurePercent + '%' : '')
      : action === Action.withdraw ? t('withdraw') : t(managed ? 'global' : 'personal');
    const title = (action === Action.publish && current ? t('upgrade') : t(action)) + ' · ' + item.id + ' ' + item.version;
    if (!confirm(title + '\n' + scope + '\n' + (action === Action.remove ? t('clear') + '\n' : '') + t('confirm'))) return;
    wait(true);
    report('');
    try {
      await update({ action, audience, ...(uploading ? { manifest: item }
        : { id: item.id, version: versioned ? item.version : undefined }) });
      if (uploading) edit(undefined);
      report(t('saved'));
    } catch (error) {
      report(t(error instanceof Response && error.status === 409 ? 'conflict'
        : audience && error instanceof Response && error.status === 400 ? 'invalidAudience' : 'error'));
      refresh();
    } finally { wait(false); }
  };
  const publish = <button className="publish" disabled={!!issue || stale} onClick={() => manifest && change(Action.publish, manifest)}>
    {t(current ? 'upgrade' : 'publish')}</button>;
  return <>
    <button type="button" title={t('plugins')} aria-label={t('plugins')} onClick={open}><Puzzle />{standalone && t('plugins')}</button>
    {createPortal(<dialog className="plugin-manager" data-editing={!!draft} ref={modal} onClose={() => setOpened(false)} aria-label={t('plugins')} onClickCapture={() => report('')}>
      <div className="tools"><b>{t('plugins')}</b>
        <small>{snapshot ? t('revision') + ' ' + snapshot.revision : !offline && t('loading')}</small>
        <button onClick={refresh}>{t('refresh')}</button>
        <button aria-label={t('close')} onClick={() => modal.current?.close()}><X /></button>
      </div>
      {offline && <em role="alert">{t('offline')}</em>}
      {snapshot && <fieldset disabled={busy}>
        <p>{t(!snapshot.canManage ? 'read' : managed ? 'managed' : 'personal')}</p>
        {managed && opened && snapshot.canManage && <HealthPanel request={request} revision={snapshot.revision} />}
        {!snapshot.items.length && <p>{t('empty')}</p>}
        {snapshot.items.map(plugin => {
          const { manifest: m, enabled, previous, rollout, unpublished, latestVersion } = plugin;
          const trial = snapshot.checks?.find(c => c.id === m.id);
          return <div className="plugin-entry" key={m.id}>
          <div><b>{label(m.name)}</b> · {t(enabled ? 'enabled' : 'disabled')}<br/><small>{m.id} · {unpublished ? t('pending') : (snapshot.canManage ? t('stable') + ' ' : '') + m.version}</small></div>
          {trial && !standalone && <Feedback key={trial.batch} trial={trial} report={state.report} />}
          {snapshot.canManage && <div>
            <button disabled={!!rollout} onClick={() => start(JSON.stringify(nextVersion({ ...m, version: latestVersion ?? m.version }), null, 2))}>{t('edit')}</button>
            <button onClick={() => download(m.id + '.json', new Blob([JSON.stringify(m)], { type: 'application/json' }))}>{t('export')}</button>
            <button onClick={() => change(enabled ? Action.disable : Action.enable, m)}>{t(enabled ? 'disable' : 'enable')}</button>
            {previous && !rollout && <button onClick={() => change(Action.rollback, previous)}>{t('rollback')} {previous.version}</button>}
            <button disabled={!!rollout} onClick={() => change(Action.remove, m)}>{t('remove')}</button>
          </div>}
          {snapshot.canManage && <ReleaseTools key={snapshot.revision} request={request} change={change}
            revision={snapshot.revision} plugin={plugin} managed={managed} />}
        </div>;
        })}
        {snapshot.canManage && <>
          <p><small>{t('help')}</small></p>
          <button onClick={() => start(JSON.stringify({
            apiVersion: 1, id: 'workspace-theme', version: '1.0.0', name: t('themeName'),
            appearance: { palette: Palette.blue },
          }, null, 2))}>{t('new')}</button>
          <button onClick={() => start(JSON.stringify(example, null, 2))}>{t('sample')}</button>
          <button onClick={() => file.current?.click()}>{t('import')}</button>
          <input ref={file} type="file" hidden accept=".json,application/json" onChange={async e => {
            const selected = e.target.files?.[0];
            e.target.value = '';
            if (!selected) return;
            if (selected.size > manifestLimit) return report(t('invalid'));
            try { start(await selected.text()); } catch { report(t('error')); }
          }} />
          {draft && <div>
            {manifest && <>
              <AppearanceEditor manifest={manifest} change={design} />
              <PluginDesigner manifest={manifest} change={design} />
            </>}
            <details className="plugin-json" open={!manifest || undefined}>
              <summary>{t('details')}{manifest && <small> · {size} / {manifestLimit} {t('bytes')}
                {current && ' · ' + current.manifest.version + ' → ' + manifest.version}</small>}</summary>
              <textarea aria-label={t('manifest')} spellCheck={false} maxLength={manifestLimit * 2}
                value={draft.text} onChange={e => edit({ ...draft, design: undefined, text: e.target.value })} />
            </details>
            {issue && draft.text && <em>{issue}</em>}
            {stale && <div><em>{t('stale')}</em><button onClick={() => edit({ ...draft, revision: snapshot.revision })}>{t('review')}</button></div>}
            <div>{managed && manifest ? <StageButton key={snapshot.revision} request={request} manifest={manifest}
              change={change} disabled={!!issue || stale}>{publish}</StageButton> : publish}
              <button onClick={() => edit(undefined)}>{t('cancel')}</button></div>
          </div>}
        </>}
      </fieldset>}
      <output>{message}</output>
    </dialog>, document.body)}
  </>;
}

class WidgetBoundary extends Component<{ children: ReactNode; fail: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.fail(); }
  render() { return this.state.failed ? <span>{t('broken')}</span> : this.props.children; }
}

type SlotProps = {
  slot: Slot; state: PluginState; open?: (tab: Tab) => void; insert?: (text: string) => void; available: number;
};
function PluginWidget({ widget, context }: {
  widget: PluginState['layout']['widgets'][number]; context: SlotProps;
}) {
  const { item, name, id } = widget;
  const { state, open, insert, available } = context;
  const source = label(name);
  const [broken, fail] = useState(false);
  function invoke(action: () => void) {
    try {
      action();
      void state.report(id, Signal.used);
    } catch {
      fail(true);
      void state.report(id, Signal.failed);
    }
  }
  if (broken) return <span>{t('broken')}</span>;
  if (item.type === Widget.note) return <span title={source}>{label(item.label)}</span>;
  if (item.type === Widget.open) return <button type="button" title={source + ' · ' + t('open')}
    onClick={() => invoke(() => open?.(item.target))}><ArrowUpRight />{label(item.label)}</button>;
  const text = label(item.text);
  return <button type="button" title={source + ' · ' + t('insert') + '\n' + text}
    disabled={!insert || text.length > available} onClick={() => invoke(() => insert?.(text))}><Plus />{label(item.label)}</button>;
}

export function PluginSlot(props: SlotProps) {
  const { slot, state, open } = props;
  const widgets = state.layout.widgets.filter(({ item }) => slot === item.slot && (item.type !== Widget.open || open));
  if (!widgets.length) return null;
  return <div className="plugin-slot" data-slot={slot}>{widgets.map(widget =>
    <WidgetBoundary key={widget.key + ':' + state.snapshot?.revision} fail={() => void state.report(widget.id, Signal.failed)}>
      <PluginWidget widget={widget} context={props} />
    </WidgetBoundary>)}</div>;
}

export function WelcomeTitle({ text, fallback }: { text?: Label; fallback: string }) {
  return <h1>{text ? label(text) : fallback}</h1>;
}
