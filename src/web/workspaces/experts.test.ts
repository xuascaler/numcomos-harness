import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { AgentPersonaFile } from '../../main/libs/agentPersonaFiles';
import { AgentModelSelectionMode, AgentSource } from '../../shared/agent/constants';
import { createExpertCatalogFixture } from '../../shared/agent/expertCatalogFixture';
import { ExpertUpgradeStatus } from '../../shared/agent/presets';
import { EXPERT_QUERY, ExpertAction } from './constants';
import { createExperts } from './experts';
import { createRegistry } from './registry';

test('uses desktop preset ownership, idempotent installs, version checks and persona writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lobster-experts-'));
  const registry = createRegistry(root);
  try {
    const catalog = createExpertCatalogFixture();
    const template = catalog.experts[0];
    const file = join(root, 'catalog.json');
    template.revision = 1;
    writeFileSync(file, JSON.stringify(catalog));
    let busy = false;
    const experts = createExperts(registry, root, () => busy, file);
    async function call(action: ExpertAction, body = {}) {
      const reply = await experts.request(new Request('http://localhost/?' + EXPERT_QUERY + '=' + action,
        { method: 'POST', body: JSON.stringify(body) }));
      expect(reply.status).toBe(200);
      return reply.json();
    }
    const agent = await call(ExpertAction.Install, { id: template.id });
    expect(agent).toMatchObject({ source: AgentSource.Preset, presetRevision: 1, modelSelectionMode: AgentModelSelectionMode.Inherit });
    const persona = join(root, 'workspaces', agent.id, AgentPersonaFile.Soul);
    writeFileSync(persona, 'Manual edit');
    experts.profile({ enabled: false }, agent);
    expect(await call(ExpertAction.Install, { id: template.id })).toMatchObject({ id: agent.id, enabled: true });
    expect(readFileSync(persona, 'utf8')).toBe('Manual edit');
    expect((await call(ExpertAction.Presets)).some((entry: { id: string }) => entry.id === template.id)).toBe(false);
    template.revision = 2;
    template.systemPrompt = template.systemPromptEn = 'Updated instructions';
    writeFileSync(file, JSON.stringify(catalog));
    const offer = { id: agent.id, revision: 2 };
    busy = true;
    expect(await call(ExpertAction.Upgrade, offer)).toBe(ExpertUpgradeStatus.Busy);
    busy = false;
    expect(await call(ExpertAction.Upgrade, { ...offer, revision: 3 })).toBe(ExpertUpgradeStatus.Unavailable);
    expect(readFileSync(persona, 'utf8')).toBe('Manual edit');
    expect(await call(ExpertAction.Upgrade, offer)).toBe(ExpertUpgradeStatus.Updated);
    expect(readFileSync(persona, 'utf8').trim()).toBe(template.systemPrompt);
    expect(registry.find(agent.id)?.presetRevision).toBe(2);
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
