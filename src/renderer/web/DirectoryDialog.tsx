import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { DIRECTORY_ROUTE, DirectoryAction, type FolderListing } from '../../web/workspaces/constants';
import { agentCwd, apiJson, defaultDirectory, getAgentId, postJson } from './api';
import { basename, t } from './files';

type Select = Window['electron']['dialog']['selectDirectory'];

function DirectoryForm({ agentId, finish }: { agentId: string; finish: (path: string | null) => void }) {
  const [path, setPath] = useState(agentCwd(agentId));
  const [listing, setListing] = useState<FolderListing>();
  const [newName, setNewName] = useState<string>();
  const [error, setError] = useState(false);
  const [createError, setCreateError] = useState(false);
  const [pending, setPending] = useState(false);

  const open = useCallback(async (folder: string, name?: string) => {
    setPending(true);
    setError(false);
    setCreateError(false);
    try {
      const action = name === undefined ? DirectoryAction.Browse : DirectoryAction.Create;
      const next = await apiJson<FolderListing>(DIRECTORY_ROUTE, postJson({ path: folder, action, name }), agentId);
      if (agentId !== getAgentId()) return finish(null);
      setListing(next);
      setPath(next.path);
      setNewName(undefined);
    } catch {
      if (name === undefined) setError(true);
      else setCreateError(true);
    } finally { setPending(false); }
  }, [agentId, finish]);

  useEffect(() => { void open(agentCwd(agentId)); }, [agentId, open]);

  return (
    <form className="flex flex-col gap-4 p-6" onSubmit={async event => {
      event.preventDefault();
      if (pending || !path.trim()) return;
      if (newName !== undefined) { if (newName.trim()) await open(path, newName); return; }
      setPending(true);
      try {
        const result = await apiJson<{ path: string }>(DIRECTORY_ROUTE, postJson({ path }), agentId);
        finish(agentId === getAgentId() ? result.path : null);
      } catch {
        setError(true);
        setPending(false);
      }
    }}>
      <h2 id="web-directory-title" className="text-lg font-semibold">{t('webPickDirectory')}</h2>
      <p className="text-sm leading-6 text-secondary">{t('webDirectoryHint')}</p>
      <label className="text-sm font-medium">
        {t('webDirectoryPath')}
        <input autoFocus required autoComplete="off" spellCheck={false} value={path} disabled={pending}
          onFocus={event => event.target.select()}
          onChange={event => { setPath(event.target.value); setError(false); setNewName(undefined); setCreateError(false); }}
          className="mt-2 h-10 w-full rounded-lg border border-border bg-surface px-3 font-normal text-foreground outline-none focus:border-primary" />
      </label>
      <div className="flex items-center gap-3 text-sm text-primary">
        <button type="button" disabled={pending || !path.trim()} onClick={() => void open(path)}>{t('webBrowseFolder')}</button>
        {listing?.path === path && listing.parent && <button type="button" disabled={pending}
          onClick={() => void open(listing.parent!)}>↑ {t('webUpFolder')}</button>}
        {listing?.path === path && <button type="button" disabled={pending} className="ml-auto"
          onClick={() => { setNewName(newName === undefined ? '' : undefined); setCreateError(false); }}>{t('webNewFolder')}</button>}
      </div>
      {newName !== undefined && <input autoFocus value={newName} required disabled={pending}
        aria-label={t('webNewFolderName')} placeholder={t('webNewFolderName')} onChange={event => setNewName(event.target.value)}
        className="h-10 rounded-lg border border-border bg-surface px-3 text-sm" />}
      {listing?.path === path && <div className="max-h-[30vh] overflow-y-auto rounded-lg border border-border p-1 text-sm">
        {!listing.children.length && <p className="p-2 text-secondary">{t('webNoFolders')}</p>}
        {listing.children.map(folder => <button type="button" key={folder} onClick={() => void open(folder)} disabled={pending}
          className="block w-full truncate rounded px-3 py-2 text-left hover:bg-surface-raised">{basename(folder)}</button>)}
      </div>}
      {createError && <p role="alert" className="text-sm text-red-600">{t('webCreateFolderError')}</p>}
      {error && <p role="alert" className="text-sm text-red-600">{t('webDirectoryInvalid')}</p>}
      <div className="flex items-center gap-2 text-sm">
        <button type="button" disabled={pending} onClick={() => void open(defaultDirectory())}
          className="mr-auto text-primary hover:underline">{t('webDirectoryDefault')}</button>
        <button type="button" onClick={() => finish(null)}
          className="rounded-lg px-3 py-2 text-secondary hover:bg-surface-raised">{t('cancel')}</button>
        <button type="submit" disabled={pending || !path.trim()}
          className="rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">{t(newName !== undefined ? 'webNewFolder' : 'webDirectoryApply')}</button>
      </div>
    </form>
  );
}

// A browser file picker does not reveal native paths. The local service validates
// a typed folder and returns its canonical path before the caller changes state.
export const selectDirectory: Select = () => new Promise(resolve => {
  const dialog = document.createElement('dialog');
  dialog.className = 'm-auto w-[500px] max-w-[94vw] rounded-2xl border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/25';
  dialog.setAttribute('aria-labelledby', 'web-directory-title');
  document.body.append(dialog);
  const root = createRoot(dialog);
  let open = true;
  const finish = (path: string | null) => {
    if (!open) return;
    open = false;
    dialog.close();
    root.unmount();
    dialog.remove();
    resolve({ success: true, path });
  };
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
  dialog.addEventListener('keydown', event => event.stopPropagation());
  dialog.showModal();
  root.render(<DirectoryForm agentId={getAgentId()} finish={finish} />);
});
