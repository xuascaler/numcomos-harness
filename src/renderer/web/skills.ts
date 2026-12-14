import { type EmailCheck, EmailStatus, ignoredSkillPath, SkillAction, SkillArchive, SkillError, SkillPicker } from '@shared/localWeb/skillConstants';

import { AgentRoute } from '../../web/agent/constants';
import { i18nService } from '../services/i18n';
import type { EmailSkillAccountsConfig } from '../services/skill';
import type { Skill } from '../types/skill';
import { apiJson, getAgentId, postJson } from './api';

const messages: Record<string, string> = {
  [SkillError.Invalid]: 'webSkillInvalid', [SkillError.Source]: 'webSkillSource', [SkillError.Expired]: 'webSkillExpired',
  [SkillError.Missing]: 'webSkillMissing', [SkillError.TooLarge]: 'webSkillLarge', [SkillError.Download]: 'skillDownloadFailed',
};

function pick(folder: boolean): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    if (folder) input.webkitdirectory = true;
    else input.accept = '.zip';
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

async function pack(files: File[], folder: boolean): Promise<Blob> {
  const { Limits } = SkillArchive;
  if (!folder) {
    if (files[0].size > Limits.maxFileBytes) throw new Error(SkillError.TooLarge);
    return files[0];
  }
  const data: Record<string, Uint8Array> = Object.create(null);
  let total = 0;
  let count = 0;
  for (const file of files) {
    if (!file.webkitRelativePath || ignoredSkillPath(file.webkitRelativePath)) continue;
    total += file.size;
    if (++count > Limits.maxParts || file.size > Limits.maxPartBytes || total > Limits.maxExpandedBytes) {
      throw new Error(SkillError.TooLarge);
    }
    data[file.webkitRelativePath] = new Uint8Array(await file.arrayBuffer());
  }
  const { zipSync } = await import('fflate');
  const bytes = zipSync(data, { level: 1 });
  if (bytes.length > Limits.maxFileBytes) throw new Error(SkillError.TooLarge);
  return new Blob([new Uint8Array(bytes)]);
}

type Result = { skills?: Skill[]; path?: string; auditReport?: unknown; pendingInstallId?: string };
const listeners = new Set<() => void>();
const pending = new Map<string, string>();
export const notifySkillsChanged = () => listeners.forEach(fn => fn());

async function request(init?: RequestInit, agentId = getAgentId()) {
  const data = await apiJson<Result>(AgentRoute.Skills, init, agentId);
  if (data.pendingInstallId) pending.set(data.pendingInstallId, agentId);
  if (init && data.skills) notifySkillsChanged();
  return { success: true, ...data };
}

export const skills = {
  getEmailAccountsConfig: id => apiJson<{ success: boolean; config: EmailSkillAccountsConfig }>(
    AgentRoute.Skills, postJson({ id, action: SkillAction.EmailRead }),
  ),
  setEmailAccountsConfig: (id, config) => apiJson<{ success: boolean }>(
    AgentRoute.Skills, postJson({ id, action: SkillAction.EmailWrite, config }),
  ),
  async testEmailAccountConnectivity(id, account) {
    type Check = { code: EmailCheck; level: EmailStatus; durationMs: number };
    type Result = { testedAt: number; verdict: EmailStatus; checks: Check[] };
    const { result } = await apiJson<{ result: Result }>(AgentRoute.Skills, postJson({ id, action: SkillAction.EmailTest, account }));
    const checks = result.checks.map(check => ({
      ...check, message: i18nService.t(check.level === EmailStatus.Pass ? 'emailTestSuccess' : 'webEmailCheckFailed'),
    }));
    return { success: true, result: { ...result, checks } };
  },
  list: () => request(),
  getRoot: () => request(),
  setEnabled: options => request(postJson({ ...options, action: SkillAction.SetEnabled })),
  delete: id => request(postJson({ action: SkillAction.Delete, id })),
  async upgrade(id, source) {
    try { return await request(postJson({ action: SkillAction.Upgrade, id, source })); }
    catch { return { success: false, error: i18nService.t('skillUpgradeFailed') }; }
  },
  async download(source) {
    const id = getAgentId();
    try {
      if (source !== SkillPicker.Folder && source !== SkillPicker.Zip) {
        return await request(postJson({ action: SkillAction.Import, source }), id);
      }
      const folder = source === SkillPicker.Folder;
      const files = await pick(folder);
      if (!files.length) return { success: false, cancelled: true };
      const body = await pack(files, folder);
      return await request({ method: 'POST', headers: { 'Content-Type': SkillArchive.Mime }, body }, id);
    } catch (error) {
      const key = error instanceof Error ? messages[error.message] : undefined;
      return { success: false, error: i18nService.t(key ?? 'skillDownloadFailed') };
    }
  },
  async confirmInstall(pendingId, review) {
    const agentId = pending.get(pendingId);
    pending.delete(pendingId);
    try { return await request(postJson({ action: SkillAction.Confirm, pendingId, review }), agentId); }
    catch { return { success: false, error: i18nService.t('webSkillExpired') }; }
  },
  onChanged(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  refreshPluginSkillIds: async () => ({ success: true, pluginSkillIds: [] }),
  fetchMarketplace: async () => ({
    success: true, ...await apiJson<{ data: string }>(AgentRoute.Skills, postJson({ action: SkillAction.Marketplace })),
  }),
  autoRoutingPrompt: async () => ({
    success: true, ...await apiJson<{ prompt: string | null }>(AgentRoute.Skills, postJson({ action: SkillAction.Routing })),
  }),
} satisfies Partial<Window['electron']['skills']>;
