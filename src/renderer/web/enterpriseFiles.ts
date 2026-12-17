import { OfficeFileError } from '@shared/office/core/officeFile';

import { EditorAction, type FileEntry, Route } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import { OfficeRoute } from '../../web/office/constants';
import { FilesRoute } from '../../web/workspaces/constants';

const success = (value: unknown) => Response.json({ success: true, value });
const failure = (code: OfficeFileError) => Response.json({ success: false, code });
const handles = new Map<string, { name: string; scope: string }>();
const actions = new Map<string, string>([
  [OfficeRoute.Create, EditorAction.create], [OfficeRoute.Open, EditorAction.open],
  [OfficeRoute.Read, EditorAction.read], [OfficeRoute.Save, EditorAction.save],
  [OfficeRoute.Checkpoint, EditorAction.checkpoint], [OfficeRoute.DiscardDraft, EditorAction.discard],
]);

async function editor(host: EnterpriseHost, { pathname, searchParams }: URL, init: RequestInit) {
  const id = searchParams.get('sessionId') ?? '';
  const file = handles.get(id);
  if (pathname !== OfficeRoute.Create && pathname !== OfficeRoute.Open && file?.scope !== host.scope) {
    return failure(OfficeFileError.Forbidden);
  }
  if (pathname === OfficeRoute.Release) { handles.delete(id); return success(null); }
  if (pathname === OfficeRoute.KeepAlive) return success(null);
  const action = actions.get(pathname);
  if (!action) return failure(OfficeFileError.Unsupported);
  const name = file?.name ?? searchParams.get('filePath') ?? '';
  const key = 'lobster-editor:' + host.scope;
  const tab = sessionStorage.getItem(key) ?? crypto.randomUUID();
  sessionStorage.setItem(key, tab);
  const params = new URLSearchParams({ action, name, tab });
  for (const field of ['revision', 'baseVersion']) {
    if (searchParams.has(field)) params.set(field, searchParams.get(field)!);
  }
  const res = await host.request(Route.editor + '?' + params, { method: 'POST', body: init.body });
  if (pathname !== OfficeRoute.Open) return res;
  const result = await res.json();
  if (!result.success) return Response.json(result);
  const sessionId = crypto.randomUUID();
  handles.set(sessionId, { name, scope: host.scope });
  return success({ ...result.value, sessionId });
}

export async function enterpriseFiles(host: EnterpriseHost, path: string, init: RequestInit) {
  const url = new URL(path, 'https://renderer.invalid');
  const query = url.searchParams;
  const name = query.get('filePath') ?? '';
  const target = '?name=' + encodeURIComponent(name);
  const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) });
  try {
    if (url.pathname === FilesRoute.Services) return success([]);
    if (!host.agent) return failure(OfficeFileError.Forbidden);
    switch (url.pathname) {
      case FilesRoute.List: {
        const mode = query.has('recursive') ? '&recursive=1' : '&metadata=1';
        const entries: FileEntry[] = await (await host.request(Route.folder + target + mode)).json();
        return success(entries.map(item => ({ ...item, isDirectory: item.directory,
          filePath: item.path ?? (name ? name + '/' + item.name : item.name) })));
      }
      case FilesRoute.Upload: {
        const saved = await (await host.request(Route.transfer + target, { method: 'POST', body: init.body })).json();
        return success({ filePath: name.slice(0, name.lastIndexOf('/') + 1) + saved.name });
      }
      case FilesRoute.Rename:
        return success(await (await host.request(Route.rename, post({ filePath: name, name: query.get('name') }))).json());
      case FilesRoute.Delete:
        await host.request(Route.files, { ...post({ name }), method: 'DELETE' });
        return success(null);
      case FilesRoute.Download: {
        if (!/\.md$/i.test(name)) return await host.request(Route.transfer + target);
        const data = await (await host.request(Route.files + target)).json();
        return new Response(data.content, { headers: { 'X-File-Version': data.revision } });
      }
      case FilesRoute.Write: {
        const revision = query.get('baseVersion');
        if (!revision || typeof init.body !== 'string') return failure(OfficeFileError.InvalidFile);
        const result = await host.request(Route.files, post({ name, revision, content: init.body }));
        return success({ version: (await result.json()).revision });
      }
      default: return await editor(host, url, init);
    }
  } catch (error) {
    if (!(error instanceof Response)) throw error;
    if (url.pathname === FilesRoute.Download) return error;
    return failure(error.status === 409 ? OfficeFileError.Conflict
      : error.status === 413 ? OfficeFileError.TooLarge : OfficeFileError.Io);
  }
}
