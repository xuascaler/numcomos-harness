import { Download } from 'lucide-react';
import { useState } from 'react';

import { Office, type OfficeTarget } from '../contract';
import { column, type OfficeDocument } from '../officeDocument';
import { type AssistantProps, OfficeAssistant } from './OfficeAssistant';

const zh = {
  add: '添加段落', duplicate: '复制本页', save: '保存', export: '下载当前版本', paragraph: '段落',
  previous: '上一组', next: '下一组', rows: '行', columns: '列', unsupported: '此页无法编辑',
  sheet: '单元格显示原始值，公式只读。输入等号开头的内容会保存为文本。',
  text: '按原文格式分段编辑文字，图片和版式保留在文档中。',
};
const en: typeof zh = {
  add: 'Add paragraph', duplicate: 'Duplicate slide', save: 'Save', export: 'Download current version', paragraph: 'Paragraph',
  previous: 'Previous', next: 'Next', rows: 'Rows', columns: 'Columns', unsupported: 'Cannot edit this page',
  sheet: 'Raw cell values. Formulas are read-only. Input starting with = is saved as text.',
  text: 'Edit text by formatting run. Images and layout remain in the file.',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

type Props = AssistantProps & { doc: OfficeDocument; modified: boolean; change: () => void; save: () => void; exportFile: () => void };
export function OfficeEditor({ doc, modified, change, save, exportFile, ...assistant }: Props) {
  const [, redraw] = useState(0);
  const [row, setRow] = useState(0);
  const [col, setCol] = useState(0);
  const [offset, move] = useState(0);
  const [target, focus] = useState<OfficeTarget>();
  const [error, fail] = useState(false);
  const sheet = doc.kind === Office.sheet;
  const slides = doc.kind === Office.slides;
  const paragraphs = sheet ? [] : doc.paragraphs();
  const original = !target || target.page !== doc.page ? '' : 'cell' in target ? doc.cell(target.cell).value :
    doc.runs(paragraphs[target.paragraph])[target.run]?.textContent ?? '';
  function go(index: number) {
    try {
      doc.select(index);
      focus(undefined);
      setRow(0); setCol(0); move(0);
      redraw(n => n + 1); fail(false);
    } catch { fail(true); }
  }
  function page(update: (value: number) => void, value: number) {
    focus(undefined);
    update(value);
  }
  const columns = Array.from({ length: 8 }, (_, i) => column(col + i));
  return <div className="office" onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key === 's') { event.preventDefault(); save(); }
  }}>
    <div className="tools">
      <button className="accent" disabled={!modified} onClick={save}>{t('save')}</button>
      <button title={t('export')} onClick={exportFile}><Download /></button>
      {doc.kind === Office.word && <button onClick={() => {
        doc.appendParagraph(); move(Math.floor(paragraphs.length / 30) * 30); change();
      }}>{t('add')}</button>}
      {slides && <button onClick={() => {
        try { doc.addSlide(); change(); go(doc.page); } catch { fail(true); }
      }}>{t('duplicate')}</button>}
      {(sheet || slides) && <select value={doc.page} onChange={e => go(Number(e.target.value))}>
        {doc.pages.map((item,index) => <option key={index} value={index}>{item.name}</option>)}
      </select>}
    </div>
    {error && <em>{t('unsupported')}</em>}
    <OfficeAssistant {...assistant} key={JSON.stringify([target, modified, assistant.revision])}
      revision={modified ? null : assistant.revision} target={target} original={original} />
    <small>{t(sheet ? 'sheet' : 'text')}</small>
    {sheet ? <>
      <div className="tools">
        {t('rows')}<button disabled={!row} onClick={() => page(setRow, row - 30)}>←</button>
        <button disabled={row + 30 >= 1048576} onClick={() => page(setRow, row + 30)}>→</button>
        {t('columns')}<button disabled={!col} onClick={() => page(setCol, col - 8)}>←</button>
        <button disabled={col + 8 >= 16384} onClick={() => page(setCol, col + 8)}>→</button>
      </div>
      <div className="grid-scroll"><table><thead><tr><th />{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{Array.from({ length: Math.min(30,1048576-row) }, (_, i) => row + i + 1).map(r =>
          <tr key={r}><th>{r}</th>{columns.map(c => {
            const ref = c + r;
            const cell = doc.cell(ref);
            return <td key={ref}><input aria-label={ref} value={cell.value} readOnly={cell.locked}
              onFocus={() => focus(cell.locked ? undefined : { page: doc.page, cell: ref })}
              maxLength={32767} onChange={e => { doc.setCell(ref,e.target.value); change(); }} /></td>;
          })}</tr>)}</tbody></table></div>
    </> : <>
      <div className={slides ? 'slide-page' : 'word-page'}>
        {paragraphs.slice(offset,offset+30).map((p,i) => {
          const runs = doc.runs(p);
          return <div key={i}>
            <small>{t('paragraph')} {offset+i+1}</small>
            {(runs.length ? runs : [null]).map((node,j) => <textarea rows={1} key={j}
              aria-label={t('paragraph') + ' ' + (offset+i+1) + '.' + (j+1)} value={node?.textContent ?? ''}
              onFocus={() => focus({ page: doc.page, paragraph: offset+i, run: j })}
              onChange={e => { doc.edit(p,j,e.target.value); change(); }} />)}
          </div>;
        })}
      </div>
      {paragraphs.length > 30 && <div className="tools">
        <button disabled={!offset} onClick={() => page(move, offset - 30)}>{t('previous')}</button>
        <button disabled={offset+30 >= paragraphs.length} onClick={() => page(move, offset + 30)}>{t('next')}</button>
      </div>}
    </>}
  </div>;
}
