import { SkillAction, SkillReview } from '@shared/localWeb/skillConstants';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';

import type { InstalledKitRecord, KitStoreResponse } from '../../shared/kit/constants';
import { AgentRoute } from '../../web/agent/constants';
import SkillSecurityReport from '../components/skills/SkillSecurityReport';
import { apiJson, getAgentId, postJson } from './api';
import { notifySkillsChanged } from './skills';

type Review = ComponentProps<typeof SkillSecurityReport>;
type Installation = { auditReport?: Review['report']; pendingInstallId?: string; skillIds?: string[] };

async function ask(report: Review['report']) {
  const root = createRoot(document.createElement('div'));
  try {
    return await new Promise<Parameters<Review['onAction']>[0]>(resolve => {
      root.render(<SkillSecurityReport report={report} onAction={resolve} />);
    });
  } finally { root.unmount(); }
}

export const kits = {
  async openCatalog() {
    await apiJson(AgentRoute.Skills, postJson({ action: SkillAction.KitStore, load: true }));
  },
  fetchStore: () => apiJson<KitStoreResponse>(AgentRoute.Skills, postJson({ action: SkillAction.KitStore })),
  listInstalled: () => apiJson<{ success: boolean; installed: Record<string, InstalledKitRecord> }>(
    AgentRoute.Skills, postJson({ action: SkillAction.KitList }),
  ),
  async install({ kitId }) {
    const agent = getAgentId();
    let result = await apiJson<Installation>(AgentRoute.Skills, postJson({ action: SkillAction.KitInstall, id: kitId }), agent);
    if (result.pendingInstallId && result.auditReport) {
      const review = await ask(result.auditReport);
      result = await apiJson<Installation>(AgentRoute.Skills, postJson({
        action: SkillAction.Confirm, pendingId: result.pendingInstallId, review,
      }), agent);
      if (review === SkillReview.Cancel) return { success: false };
    }
    notifySkillsChanged();
    return { success: true, skillIds: result.skillIds };
  },
  async uninstall(id) {
    await apiJson(AgentRoute.Skills, postJson({ action: SkillAction.KitUninstall, id }));
    notifySkillsChanged();
    return { success: true };
  },
} satisfies Window['electron']['kits'] & { openCatalog(): Promise<void> };
