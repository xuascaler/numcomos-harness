import { Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { type OfficeEvidence, type OfficePreview, type OfficeTarget, Route } from '../contract';
import { requestKey } from './operationId';

const en = {
  choose: 'Select a saved paragraph segment or a non-formula cell to edit with AI.',
  first: 'Save your edits before requesting an AI preview.', preview: 'Preview edit', working: 'Generating…',
  hint: 'How should the text change?', original: 'Original', replacement: 'Suggested text', applied: 'Saved version',
  apply: 'Confirm and save', dismiss: 'Discard preview', same: 'No changes suggested.',
  failed: 'Could not generate the preview. Check the run history.', long: 'Select up to 12,000 characters.',
  stale: 'Version or selection changed. Reopen the file and review it again.',
  paragraph: 'Paragraph', source: 'Source', guide: 'Only the selected text and your instruction go to the model.',
};
const zh: typeof en = {
  choose: '选中已保存的段落文本或非公式单元格，即可使用 AI 修改。',
  first: '请先保存当前修改，再生成 AI 预览。', preview: '预览修改', working: '生成中…',
  hint: '希望如何修改这段内容？', original: '原文', replacement: '建议修改', applied: '保存版本',
  apply: '确认并保存', dismiss: '放弃预览', same: '建议内容与原文相同。',
  failed: '无法生成预览，请查看执行记录。', long: '请选择不超过 12,000 个字符的内容。',
  stale: '文件版本或选区已变化，请重新打开文件并核对。',
  paragraph: '段落', source: '来源', guide: '仅将选区原文和修改要求发送给模型。',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
function location(target: OfficeTarget) {
  return (target.page + 1) + ' · ' + ('cell' in target ? target.cell :
    t('paragraph') + ' ' + (target.paragraph + 1) + '.' + (target.run + 1));
}

export function OfficeProof({ evidence, saved }: { evidence: OfficeEvidence; saved?: string }) {
  return <div className="office-proof">
    <small title={evidence.revision}>{t('source')} · {evidence.name} · {location(evidence.target)} · {evidence.revision.slice(0,12)}</small>
    {saved && <small title={saved}>{t('applied')} · {saved.slice(0,12)}</small>}
  </div>;
}

export type AssistantProps = {
  name: string; revision: string | null; apply: (preview: OfficePreview) => void;
  request: (path: string, init?: RequestInit) => Promise<Response>;
};
export function OfficeAssistant({ name, revision, target, original, request, apply }: AssistantProps & {
  target?: OfficeTarget; original: string;
}) {
  const [instruction, edit] = useState('');
  const [preview, show] = useState<OfficePreview>();
  const [error, fail] = useState('');
  const [pending, wait] = useState(false);
  const retry = useRef<{ key: string; instruction: string } | undefined>(undefined);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  if (!revision) return <small>{t('first')}</small>;
  if (!target || !original.trim()) return <small>{t('choose')}</small>;
  if (original.length > 12000) return <small>{t('long')}</small>;
  async function generate() {
    const key = retry.current?.instruction === instruction ? retry.current.key : requestKey();
    retry.current = { key, instruction };
    const current = new AbortController();
    controller.current = current;
    wait(true);
    fail('');
    try {
      const response = await request(Route.officePreview, {
        method: 'POST', signal: current.signal, headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ name, revision, target, original, instruction }),
      });
      const result: OfficePreview = await response.json();
      if (result.evidence.revision !== revision || result.original !== original || result.evidence.name !== name) throw new Error();
      show(result);
      retry.current = undefined;
    } catch (e) {
      if (!current.signal.aborted) fail(t(e instanceof Response && e.status === 409 ? 'stale' : 'failed'));
    } finally { wait(false); }
  }
  return <div className="office-ai">
    {preview ? <>
      <OfficeProof evidence={preview.evidence} />
      <small>{t('original')}</small><pre>{original}</pre>
      <small>{t('replacement')}</small><pre className="replacement">{preview.replacement}</pre>
      {preview.replacement === original && <small>{t('same')}</small>}
      <div className="tools">
        <button className="accent" disabled={preview.replacement === original} onClick={() => apply(preview)}>{t('apply')}</button>
        <button onClick={() => show(undefined)}>{t('dismiss')}</button>
      </div>
    </> : <>
      <small title={revision}>{location(target)} · {revision.slice(0,12)}</small>
      <pre>{original}</pre>
      <input placeholder={t('hint')} aria-label={t('hint')} maxLength={2000} value={instruction}
        disabled={pending} onChange={e => edit(e.target.value)} />
      <div className="tools">
        <button className="accent" onClick={generate} disabled={pending || !instruction.trim()}>
          <Sparkles />{t(pending ? 'working' : 'preview')}</button>
        <small>{t('guide')}</small>
      </div>
    </>}
    {error && <em role="alert">{error}</em>}
  </div>;
}
