import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';

import { DECISION_EVALUATE_TOOL_NAME, DecisionModelIpcChannel as Action, DecisionModelProvider } from '../../shared/decisionModel/constants';
import { initialConfig, publicModelConfig, updateConfig } from './config';
import { decisionAction, decisionProvider } from './decision';

test('decision tools follow the encrypted model profile without returning credentials or moving keys to another endpoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'web-decision-'));
  try {
    const settings = { config: updateConfig({
      model: 'chat', baseUrl: 'http://localhost/v1', storagePassword: 'fixture-password',
    }, undefined, directory) };
    const provider = decisionProvider(() => settings.config);
    const send = async (action: Action, draft?: object) => (await decisionAction(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ action, draft }),
    }), settings)).json();
    expect(provider.listDescriptors()).toEqual([]);
    const view = await send(Action.SaveConfig, {
      enabled: true, provider: DecisionModelProvider.Compatible, model: 'test', apiKey: 'secret-fixture',
      endpoint: 'https://decision.invalid/v1/systemone',
    });
    expect(view.active).toBe(true);
    expect(JSON.stringify([view, publicModelConfig(settings.config)])).not.toContain('secret-fixture');
    expect(provider.listDescriptors()[0]?.name).toBe(DECISION_EVALUATE_TOOL_NAME);
    settings.config = updateConfig({ unlockPassword: 'fixture-password' }, initialConfig(directory), directory);
    expect(settings.config.decision?.apiKey).toBe('secret-fixture');
    expect(await send(Action.GetConfig)).toEqual(view);
    const remote = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [{ id: 'test' }] }));
    vi.stubGlobal('fetch', remote);
    expect((await send(Action.DiscoverModels, view)).ok).toBe(true);
    expect(remote.mock.calls[0][0]).toBe('https://decision.invalid/v1/models');
    expect(new Headers(remote.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer secret-fixture');
    expect((await send(Action.SaveConfig, { ...view, endpoint: 'https://else.invalid' })).active).toBe(false);
    expect(provider.listDescriptors()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  }
});
