import { ArrowUpTrayIcon, PlusIcon } from '@heroicons/react/24/outline';
import { useRef, useState } from 'react';

import { Office, transferLimit } from '../../../apps/web/contract';
import { enterprise } from './enterpriseHost';
import { errorMessage, t, upload } from './files';

const formats = ['md', ...Object.values(Office)];
const action = 'flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-sm hover:bg-surface-raised disabled:opacity-50';

export function EnterpriseLibraryActions({ refresh }: { refresh: () => void }) {
  const files = useRef<HTMLInputElement>(null);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const [creating, show] = useState(false);
  if (!enterprise?.agent) return null;
  async function run(operation: () => Promise<void>) {
    report('');
    wait(true);
    try { await operation(); show(false); } catch (err) { report(errorMessage(err)); }
    finally { wait(false); refresh(); }
  }
  return <>
    <input type="file" multiple hidden ref={files} onChange={e => {
      const selected = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (!selected.length) return;
      void run(async () => {
        for (const file of selected) {
          if (file.size > transferLimit) throw new RangeError();
          await upload(file.name, file);
        }
      });
    }} />
    <button type="button" className={action} disabled={busy} onClick={() => files.current?.click()}>
      <ArrowUpTrayIcon className="h-4 w-4" />{t('webImport')}
    </button>
    <button type="button" className={action} aria-expanded={creating} disabled={busy} onClick={() => show(!creating)}>
      <PlusIcon className="h-4 w-4" />{t('webNewFile')}
    </button>
    {creating && <form className="flex w-full flex-wrap items-center gap-2" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      const name = String(data.get('name')).trim();
      if (!name || name.includes('/')) return report(t('webFailed'));
      void run(async () => { await upload(name + '.' + data.get('format')); });
    }}>
      <input name="name" placeholder={t('webFileName')} required maxLength={138}
        className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm" />
      <select name="format" className={action + ' bg-background'}>{formats.map(ext => <option key={ext}>{ext}</option>)}</select>
      <button className={action} disabled={busy}>{t('webNewFile')}</button>
    </form>}
    {error && <span role="alert" className="text-sm text-red-500">{error}</span>}
  </>;
}
