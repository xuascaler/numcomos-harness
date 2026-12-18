import { OfficeFileError, type OfficeResult } from '@shared/office/core/officeFile';
import { officeEditorForPath } from '@shared/office/editors';

import { AgentError } from '../../web/agent/constants';
import { OfficeRoute } from '../../web/office/constants';
import { FilesRoute, type WorkspaceEntry } from '../../web/workspaces/constants';
import { i18nService } from '../services/i18n';
import { agentCwd, apiFetch, apiJson, getAgentId } from './api';

export const t = (key: string) => i18nService.t(key);
export const fileUrl = (route: OfficeRoute | FilesRoute, filePath: string, params?: Record<string, string>) =>
  route + '?' + new URLSearchParams({ filePath, ...params });

/** Use native paths in renderer state and project-relative filenames in the file API. */
export function relativePath(path: string, agentId = getAgentId()) {
  const root = agentCwd(agentId).replace(/\\/g, '/').replace(/\/$/, '');
  if (/^[a-z]:[\\/]/i.test(path)) path = path.replace(/\\/g, '/');
  if (path === root || path === root + '/' || !path) return '';
  const relative = path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
  if (/[\\:\0]/.test(relative) || relative.split('/').some(part => !part || part.startsWith('.'))) {
    throw new Error(OfficeFileError.Forbidden);
  }
  return relative;
}

export function virtualPath(path: string, agentId = getAgentId(), cwd = agentCwd(agentId)) {
  const relative = relativePath(path, agentId);
  const separator = cwd.includes('\\') ? '\\' : '/';
  return relative ? cwd.replace(/[\\/]$/, '') + separator + relative.split('/').join(separator) : cwd;
}

export const basename = (path: string) => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);

export async function filesRequest<T>(path: string, init?: RequestInit, agentId = getAgentId(), cwd = agentCwd(agentId)): Promise<T> {
  const result = await apiJson<OfficeResult<T>>(path, init, agentId, cwd);
  if (!result.success) throw new Error(result.code);
  return result.value;
}

export function directory(path = '', agentId = getAgentId(), recursive = false) {
  return filesRequest<WorkspaceEntry[]>(fileUrl(FilesRoute.List, relativePath(path, agentId), recursive ? { recursive: '1' } : undefined), undefined, agentId);
}

export async function upload(name: string, file?: Blob, agentId = getAgentId(), cwd = agentCwd(agentId)) {
  const route = !file && officeEditorForPath(name) ? OfficeRoute.Create : FilesRoute.Upload;
  const result = await filesRequest<{ filePath: string }>(
    fileUrl(route, relativePath(name, agentId)), { method: 'POST', body: file }, agentId, cwd);
  return virtualPath(result.filePath, agentId, cwd);
}

export async function readFile(name: string, agentId = getAgentId()) {
  const response = await apiFetch(fileUrl(FilesRoute.Download, relativePath(name, agentId)), {}, agentId, agentCwd(agentId));
  if (!response.ok) throw new Error(OfficeFileError.Io);
  return response;
}

export async function downloadFile(name: string) {
  const response = await readFile(name);
  downloadBlob(await response.blob(), basename(name));
}

export function downloadBlob(blob: Blob, name: string) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

const errors: Record<string, string> = {
  PAST_TIME: 'webInvalidTime',
  [OfficeFileError.InvalidFile]: 'webInvalid', [OfficeFileError.Unsupported]: 'webInvalid',
  [OfficeFileError.TooLarge]: 'webTooLarge', [OfficeFileError.Conflict]: 'webConflict',
  [OfficeFileError.InUse]: 'webConflict', '413': 'webTooLarge',
  [AgentError.NotConfigured]: 'webNoModel', [AgentError.Provider]: 'webModelFailed',
  [AgentError.Auth]: 'webModelFailed', [AgentError.Network]: 'webNetwork',
  [AgentError.InvalidConfig]: 'webModelFailed', [AgentError.Busy]: 'webBusy',
  [AgentError.RateLimit]: 'webRateLimited', [AgentError.DshUnavailable]: 'webDshUnavailable',
  [AgentError.Budget]: 'webModelBudget',
  [AgentError.OfficeTimeout]: 'webOfficeTimeout', [AgentError.Expired]: 'coworkApprovalExpired',
};

export function errorMessage(error: unknown) {
  if ((error instanceof TypeError && /fetch|network|load failed/i.test(error.message))
    || (error instanceof DOMException && error.name === 'TimeoutError')) return t('webOffline');
  return t(error instanceof Error ? errors[error.message] ?? 'webFailed' : 'webFailed');
}
