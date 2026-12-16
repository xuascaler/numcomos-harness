import { ArrowUp, Download, FilePlus2, FileText, Folder, FolderPlus, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { type FileEntry, Office, officeKind, type OfficePreview, Route, transferLimit } from '../contract';
import { OfficeDocument } from '../officeDocument';
import { download } from './download';
import { OfficeEditor } from './OfficeEditor';
import { Picture, Preview } from './Preview';

const en = {
  office: 'New Office file', invalid: 'Cannot edit this Office file. Check the format, size and protection settings.',
  root: 'Workspace', up: 'Parent folder', folder: 'New folder', create: 'New file', save: 'Save', refresh: 'Refresh',
  import: 'Import files', drop: 'Drop files here · 8 MiB each', remove: 'Delete', download: 'Download',
  discard: 'Discard unsaved changes?', confirm: 'Delete this item?', empty: 'Empty folder', close: 'Close',
  preview: 'Preview', edit: 'Edit', use: 'Reference in chat', failed: 'Cannot open or change this item. Try downloading it.',
  conflict: 'File changed on the server. Download your draft before reopening.', exists: 'Name already in use.',
  limit: 'Close a tab first (maximum 10).', saved: 'Saved', draft: 'Download draft', filter: 'Filter files',
};
const zh: typeof en = {
  office: '新建 Office 文件', invalid: '无法编辑此 Office 文件，请检查格式、大小和保护设置。',
  root: '工作区', up: '上一级', folder: '新建目录', create: '新建文件', save: '保存', refresh: '刷新',
  import: '导入文件', drop: '拖入文件 · 每个最多 8 MiB', remove: '删除', download: '下载',
  discard: '放弃未保存的修改？', confirm: '确认删除此项？', empty: '空目录', close: '关闭',
  preview: '预览', edit: '编辑', use: '在对话中引用', failed: '无法打开或修改此项，可尝试下载。',
  conflict: '服务器文件已变化，请先下载草稿，再重新打开。', exists: '名称已被占用。',
  limit: '最多打开 10 个文件，请先关闭一个标签。', saved: '已保存', draft: '下载草稿', filter: '筛选文件',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
type Tab = { office?: OfficeDocument; modified?: boolean; path: string; text: string; original: string; revision: string | null; image?: Blob; preview: boolean };
type Props = { request: (url: string, init?: RequestInit) => Promise<Response>; reference: (path: string) => void; visible: boolean; disabled: boolean };
const basename = (path: string) => path.split('/').at(-1)!;
const url = (route: string, path: string) => route + '?name=' + encodeURIComponent(path);
const dirty = (tab: Tab) => !!tab.modified || tab.revision === null || tab.text !== tab.original;

export function Files({ request, reference, visible, disabled }: Props) {
  const [entries, list] = useState<FileEntry[]>([]);
  const [folder, navigate] = useState('');
  const [tabs, update] = useState<Tab[]>([]);
  const [selected, select] = useState('');
  const [busy, wait] = useState(false);
  const [filter, search] = useState('');
  const [notice, report] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const active = tabs.find(tab => tab.path === selected);
  const full = (name: string) => folder ? folder + '/' + name : name;
  const patch = (fields: Partial<Tab>) => update(items => items.map(tab => tab.path === selected ? { ...tab, ...fields } : tab));
  async function browse(path = folder) {
    list(await (await request(url(Route.folder, path))).json());
    if (path !== folder) search('');
    navigate(path);
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    wait(true);
    report('');
    try { await fn(); } catch (error) {
      report(t(error instanceof Response && error.status === 409 ? 'conflict' : 'failed'));
    } finally { wait(false); }
  }
  useEffect(() => {
    if (visible) void run(() => browse());
    // Refresh only when the explorer becomes visible.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  const modified = tabs.some(dirty);
  useEffect(() => {
    if (!modified) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [modified]);

  function close(tab: Tab) {
    if (dirty(tab) && !confirm(t('discard'))) return;
    const remaining = tabs.filter(item => item !== tab);
    update(remaining);
    if (tab === active) select(remaining.at(-1)?.path ?? '');
    report('');
  }
  async function open(path: string, create = false) {
    if (tabs.some(tab => tab.path === path)) return select(path);
    if (tabs.length >= 10) return report(t('limit'));
    const tab: Tab = { path, text: '', original: '', revision: null, preview: false };
    const image = /\.(png|jpe?g|gif|webp|bmp)$/i.exec(path);
    const kind = officeKind(path);
    if (kind) {
      try {
        const res = await request(url(Route.office, path) + (create ? '&new=1' : ''));
        tab.office = new OfficeDocument(kind, await res.arrayBuffer());
        if (!create) {
          tab.revision = res.headers.get('x-office-version');
          if (!tab.revision) throw new Error();
        }
      } catch { report(t('invalid')); return; }
    } else if (image && !create) {
      const res = await request(url(Route.transfer, path));
      tab.image = new Blob([await res.arrayBuffer()], { type: 'image/' + image[1].toLowerCase().replace(/^jpg$/, 'jpeg') });
      tab.revision = '';
    } else if (!create) {
      const data = await (await request(url(Route.files, path))).json();
      tab.text = tab.original = data.content;
      tab.revision = data.revision;
      tab.preview = /\.(md|markdown|html?)$/i.test(path);
    }
    update(items => [...items, tab]);
    select(path);
  }
  function create(directory: boolean, extension?: Office) {
    let name = window.prompt(t(directory ? 'folder' : 'create'), extension ? 'Document.' + extension : '')?.trim();
    if (name && extension && !name.toLowerCase().endsWith('.' + extension)) name += '.' + extension;
    if (!name || name.includes('/')) return;
    if (entries.some(e => e.name === name)) return report(t('exists'));
    void run(async () => {
      if (!directory) return open(full(name), true);
      await request(url(Route.folder, full(name)), { method: 'POST' });
      await browse();
    });
  }
  function upload(files: File[]) {
    void run(async () => {
      const names = [];
      try {
        for (const file of files) {
          if (file.size > transferLimit) throw new RangeError();
          const res = await request(url(Route.transfer, full(file.name)),
            { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
          names.push((await res.json()).name);
        }
        report(names.join(', '));
      } finally { await browse(); }
    });
  }
  function apply(preview: OfficePreview) {
    if (!active?.office || dirty(active) || preview.evidence.name !== active.path ||
      preview.evidence.revision !== active.revision) return report(t('conflict'));
    const kind = active.office.kind;
    void run(async () => {
      const response = await request(Route.officeApply, { method: 'POST', body: JSON.stringify({
        id: preview.id, revision: preview.evidence.revision, replacement: preview.replacement,
      }) });
      const revision = response.headers.get('x-office-version');
      if (!revision) throw new Error();
      const office = new OfficeDocument(kind, await response.arrayBuffer());
      office.select(preview.evidence.target.page);
      patch({ office, modified: false, revision });
      report(t('saved'));
      await browse();
    });
  }
  function save() {
    if (!active || active.image || !dirty(active)) return;
    void run(async () => {
      if (active.office) {
        const res = await request(url(Route.office, active.path) + '&revision=' + (active.revision ?? ''), {
          method: 'POST', body: active.office.export(), headers: { 'Content-Type': 'application/octet-stream' },
        });
        patch({ modified: false, revision: (await res.json()).revision });
        report(t('saved'));
        await browse();
        return;
      }
      const res = await request(Route.files, { method: 'POST',
        body: JSON.stringify({ name: active.path, content: active.text, revision: active.revision }) });
      patch({ original: active.text, revision: (await res.json()).revision });
      report(t('saved'));
      await browse();
    });
  }
  return <fieldset className="explorer" disabled={busy} onDragOver={e => e.preventDefault()}
    onDrop={e => { e.preventDefault(); upload(Array.from(e.dataTransfer.files)); }}>
    <div className="tools">
      <button title={t('up')} disabled={!folder} onClick={() => run(() => browse(folder.split('/').slice(0,-1).join('/')))}><ArrowUp /></button>
      <button className="crumb" onClick={() => run(() => browse(''))}>{folder || t('root')}</button>
      <button title={t('create')} onClick={() => create(false)}><FilePlus2 /></button>
      <button title={t('folder')} onClick={() => create(true)}><FolderPlus /></button>
      <button title={t('import')} onClick={() => picker.current?.click()}><Upload /></button>
      <button title={t('refresh')} onClick={() => run(() => browse())}><RefreshCw /></button>
      <input hidden type="file" multiple ref={picker} onChange={e => {
        upload(Array.from(e.target.files ?? [])); e.target.value = '';
      }} />
    </div>
    <div className="tools office-new"><small>{t('office')}</small>
      <button onClick={() => create(false,Office.word)}>Word</button>
      <button onClick={() => create(false,Office.sheet)}>Excel</button>
      <button onClick={() => create(false,Office.slides)}>PPT</button>
    </div>
    <input type="search" placeholder={t('filter')} value={filter} onChange={e => search(e.target.value)} />
    <div className="listing">
      {entries.filter(e => e.name.toLowerCase().includes(filter.toLowerCase())).map(({ name, directory, size }) =>
        <div className="tools" key={name}>
          <button className="crumb" title={name} aria-current={full(name) === selected}
            onClick={() => run(() => directory ? browse(full(name)) : open(full(name)))}>
            {directory ? <Folder /> : <FileText />}<span>{name}</span></button>
          {!directory && <><small>{Math.ceil(size / 1024)} KiB</small>
            <button title={t('download')} disabled={size > transferLimit} onClick={() => run(async () => {
              download(name, await (await request(url(Route.transfer, full(name)))).blob());
            })}><Download /></button></>}
          <button title={t('remove')} disabled={tabs.some(tab => tab.path === full(name) || tab.path.startsWith(full(name) + '/'))}
            onClick={() => confirm(t('confirm')) && run(async () => {
              await request(Route.files, { method: 'DELETE', body: JSON.stringify({ name: full(name) }) });
              await browse();
            })}><Trash2 /></button>
        </div>)}
      {!entries.length && <small>{t('empty')}</small>}
    </div>
    <button className="drop" onClick={() => picker.current?.click()}>{t('drop')}</button>
    <output>{notice}</output>
    <div className="tabstrip">{tabs.map(tab => <div key={tab.path} className="tools">
      <button aria-current={tab === active} title={tab.path} onClick={() => select(tab.path)}>
        {dirty(tab) && '● '}{basename(tab.path)}</button>
      <button title={t('close')} onClick={() => close(tab)}><X /></button>
    </div>)}</div>
    {active && <div className="editor">
      <small>{active.path}</small>
      {active.office ? <OfficeEditor key={active.path} doc={active.office} modified={dirty(active)}
        request={request} name={active.path} revision={active.revision} apply={apply}
        change={() => patch({ modified: true })} save={save}
        exportFile={() => run(async () => download(basename(active.path), active.office!.export()))} />
        : active.image ? <Picture key={active.path} blob={active.image} name={active.path} /> : <>
        <div className="tools">
          <button aria-current={!active.preview} onClick={() => patch({ preview: false })}>{t('edit')}</button>
          <button aria-current={active.preview} onClick={() => patch({ preview: true })}>{t('preview')}</button>
          <button className="accent" disabled={!dirty(active)} onClick={save}>{t('save')}</button>
          <button title={t('draft')} onClick={() => download(basename(active.path), new Blob([active.text]))}><Download /></button>
        </div>
        {active.preview ? /\.(md|markdown|html?)$/i.test(active.path)
          ? <Preview text={active.text} html={/\.html?$/i.test(active.path)} /> : <pre>{active.text}</pre>
          : <textarea key={active.path} spellCheck={false} value={active.text} onChange={e => patch({ text: e.target.value })}
            onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); } }} />}
        <button disabled={disabled || dirty(active)} onClick={() => reference(active.path)}>{t('use')}</button>
      </>}
    </div>}
  </fieldset>;
}
