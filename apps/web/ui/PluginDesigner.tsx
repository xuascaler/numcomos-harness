import { ArrowDown, ArrowUp, Copy, GripVertical, Monitor, Smartphone, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';

import { type Item, type Label, type Manifest, Slot, Tab, Widget, widgetLimit } from '../uiPlugins';
import { newWidget, reorder, translate, withWidgets } from './design';

const en = {
  id: 'Plugin ID', version: 'Version', name: 'Name', components: 'Widgets', preview: 'Live preview',
  note: 'Note', prompt: 'Prompt', open: 'Shortcut', target: 'Destination', slot: 'Position',
  files: 'Files', tasks: 'Tasks', runs: 'Runs', extensions: 'Extensions',
  banner: 'Banner', sidebar: 'Sidebar', welcome: 'Welcome', composer: 'Composer',
  label: 'Label', text: 'Draft text', moveUp: 'Move up', moveDown: 'Move down', copy: 'Duplicate', remove: 'Remove widget',
  desktop: 'Desktop', mobile: 'Mobile', hint: 'Try a shortcut here without changing your workspace.',
  intro: 'How can I help?', placeholder: 'Message', defaultText: 'Summarize the following notes.',
  empty: 'Add a widget above. Drag rows or use the arrows to reorder them.', drag: 'Drag to reorder',
  localize: 'Edit in two languages', format: 'Use a lowercase ID with letters, numbers and hyphens, and a version like 1.0.0.',
};
const zh: typeof en = {
  id: '插件标识', version: '版本号', name: '插件名称', components: '组件编排', preview: '实时预览',
  note: '说明文本', prompt: '提示词', open: '快捷入口', target: '目标页面', slot: '显示位置',
  files: '文件', tasks: '定时任务', runs: '执行记录', extensions: '扩展中心',
  banner: '公告栏', sidebar: '侧栏', welcome: '欢迎区', composer: '输入区',
  label: '显示文字', text: '草稿内容', moveUp: '上移', moveDown: '下移', copy: '复制组件', remove: '删除组件',
  desktop: '桌面', mobile: '手机', hint: '可在预览区试用快捷入口和提示词，不影响当前工作台。',
  intro: '今天想完成什么？', placeholder: '输入消息', defaultText: '请总结以下内容。',
  empty: '点击上方按钮添加组件，可拖动组件或使用箭头调整顺序。', drag: '拖动排序',
  localize: '分别编辑中英文', format: '标识以小写字母开头，可含数字和连字符。版本号示例为 1.0.0。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const locales = { zh: '中文', en: 'English' } as const;
type Locale = keyof typeof locales;
const languages = Object.keys(locales) as Locale[];
const local = (value: Label, locale: Locale) => typeof value === 'string' ? value : value[locale];

function TextEditor({ title, value, change, limit }: {
  title: string; value: Label; change: (value: Label) => void; limit: number;
}) {
  function field(content: string, update: (text: string) => void, locale?: Locale) {
    return <label key={locale}>{title} {locale && locales[locale]}
      {limit > 100 ? <textarea rows={3} value={content} maxLength={limit} required onChange={e => update(e.target.value)} />
        : <input value={content} maxLength={limit} required onChange={e => update(e.target.value)} />}
    </label>;
  }
  if (typeof value === 'string') return <div>{field(value, change)}
    <button className="translate-label" onClick={() => change({ zh: value, en: value })}>{t('localize')}</button></div>;
  return <div className="translated">{languages.map(lang =>
    field(value[lang], text => change(translate(value, lang, text)), lang))}</div>;
}

function Preview({ manifest }: { manifest: Manifest }) {
  const [mobile, narrow] = useState(false);
  const [language, select] = useState<Locale>(navigator.language.startsWith('zh') ? 'zh' : 'en');
  const [demo, tryWidget] = useState<Item>();
  const active = demo && manifest.widgets?.includes(demo) ? demo : undefined;
  const { appearance, widgets } = manifest;
  const words = language === 'zh' ? zh : en;
  function area(slot: Slot) {
    const entries = widgets?.filter(w => w.slot === slot);
    if (!entries?.length) return null;
    return <div className="demo-slot" data-slot={slot}>
      {entries.map((w, i) => w.type === Widget.note ? <span key={i}>{local(w.label, language)}</span>
        : <button key={i} onClick={() => tryWidget(w)}>{local(w.label, language)}</button>)}
    </div>;
  }
  return <div className="designer-preview">
    <div className="designer-bar"><b>{t('preview')}</b>
      <select aria-label={t('preview')} value={language} onChange={e => select(e.target.value as Locale)}>
        {languages.map(lang => <option key={lang} value={lang}>{locales[lang]}</option>)}
      </select>
      <button aria-label={t('desktop')} aria-pressed={!mobile} onClick={() => narrow(false)}><Monitor /></button>
      <button aria-label={t('mobile')} aria-pressed={mobile} onClick={() => narrow(true)}><Smartphone /></button>
    </div>
    <div className="plugin-summary demo-screen" data-mobile={mobile} data-palette={appearance?.palette}
      data-density={appearance?.density} data-width={appearance?.width}>
      <div className="demo-rail"><b>{local(manifest.name, language)}</b>{area(Slot.sidebar)}</div>
      <div className="demo-chat">
        {area(Slot.banner)}
        <div className="demo-welcome"><b>{appearance?.welcome ? local(appearance.welcome, language) : words.intro}</b>
          {area(Slot.welcome)}</div>
        {area(Slot.composer)}
        <div className="demo-input" aria-live="polite">{active?.type === Widget.prompt ? local(active.text, language) : words.placeholder}</div>
        {active?.type === Widget.open && <button onClick={() => tryWidget(undefined)}>{words[active.target]} ×</button>}
      </div>
    </div>
    <small>{t('hint')}</small>
  </div>;
}

export function PluginDesigner({ manifest, change }: { manifest: Manifest; change: (value: Manifest) => void }) {
  const [index, select] = useState(0);
  const dragging = useRef<number | null>(null);
  const widgets = manifest.widgets ?? [];
  const selected = Math.min(index, Math.max(0, widgets.length - 1));
  const item = widgets[selected];
  function update(next: Item[], position: number) {
    change(withWidgets(manifest, next));
    select(position);
  }
  function replace(value: Item) {
    update(widgets.map((w, i) => i === selected ? value : w), selected);
  }
  function move(from: number, to: number) {
    update(reorder(widgets, from, to), to);
  }
  const full = widgets.length >= widgetLimit;
  return <div className="plugin-designer">
    <div className="designer-fields">
      <label>{t('id')}<input required value={manifest.id} maxLength={48}
        onChange={e => change({ ...manifest, id: e.target.value })} /></label>
      <label>{t('version')}<input required value={manifest.version} maxLength={20}
        onChange={e => change({ ...manifest, version: e.target.value })} /></label>
      <TextEditor title={t('name')} value={manifest.name} limit={64} change={name => change({ ...manifest, name })} />
    </div>
    <small>{t('format')}</small>
    <div className="designer-body">
      <div>
        <div className="designer-bar"><b>{t('components')} · {widgets.length}/{widgetLimit}</b>
          {Object.values(Widget).map(type => <button key={type} disabled={full} onClick={() =>
            update([...widgets, newWidget(type, { zh: zh[type], en: en[type] }, { zh: zh.defaultText, en: en.defaultText })], widgets.length)}>
            + {t(type)}</button>)}
        </div>
        {!item && <small>{t('empty')}</small>}
        {widgets.map((w, i) => <div className="designer-row" key={i} data-active={i === selected}
          onDragOver={e => { if (dragging.current !== null) e.preventDefault(); }}
          onDrop={e => {
            if (dragging.current === null) return;
            e.preventDefault();
            move(dragging.current, i);
            dragging.current = null;
          }}>
          <span title={t('drag')} draggable onDragStart={e => {
            dragging.current = i;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(i));
          }} onDragEnd={() => { dragging.current = null; }}><GripVertical /></span>
          <button aria-pressed={i === selected} onClick={() => select(i)}>
            <small>{t(w.slot)}</small> {local(w.label, navigator.language.startsWith('zh') ? 'zh' : 'en')}</button>
          <button aria-label={t('moveUp')} disabled={!i} onClick={() => move(i, i - 1)}><ArrowUp /></button>
          <button aria-label={t('moveDown')} disabled={i === widgets.length - 1} onClick={() => move(i, i + 1)}><ArrowDown /></button>
        </div>)}
        {item && <div className="designer-item">
          <div className="designer-bar"><b>{t(item.type)}</b>
            <button aria-label={t('copy')} disabled={full} onClick={() => update([...widgets, { ...item }], widgets.length)}><Copy /></button>
            <button aria-label={t('remove')} onClick={() => update(widgets.filter((_, i) => i !== selected), Math.max(0, selected - 1))}><Trash2 /></button>
          </div>
          <div className="translated">
            <label>{t('slot')}<select value={item.slot} onChange={e => replace({ ...item, slot: e.target.value as Slot })}>
              {Object.values(Slot).map(slot => <option key={slot} value={slot}>{t(slot)}</option>)}</select></label>
            {item.type === Widget.open && <label>{t('target')}<select value={item.target}
              onChange={e => replace({ ...item, target: e.target.value as Tab })}>
              {Object.values(Tab).map(tab => <option key={tab} value={tab}>{t(tab)}</option>)}</select></label>}
          </div>
          <TextEditor title={t('label')} value={item.label} limit={96} change={label => replace({ ...item, label })} />
          {item.type === Widget.prompt && <TextEditor title={t('text')} value={item.text} limit={2000}
            change={text => replace({ ...item, text })} />}
        </div>}
      </div>
      <Preview manifest={manifest} />
    </div>
  </div>;
}
