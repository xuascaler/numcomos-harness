import { expect, test, vi } from 'vitest';

const factory = { provider: 'deepseek-official', model: 'deepseek-flash' };
const selection = { provider: 'fixture', model: 'test' };

test('the full web view seeds only an unavailable factory default and never overwrites an explicit selection', async () => {
  const { seedWebDefault } = await import('../dsh-bundles/lobsterai-host/plugins/model-bridge-helpers.mjs');
  const saveSelection = vi.fn();
  const currentSelection = vi.fn(() => factory);
  const defaults = { currentSelection, saveSelection };
  const row = { entry: { options: { id: 'agent-default-model' } }, inherited: factory, override: {} };
  const configEditor = { configuration: () => [row] };
  const providers = [{ id: selection.provider }];
  const ctx = {
    get: (key: string) => ({ agentDefaultModel: defaults, configEditor })[key],
    llm: {
      listProviders: () => providers,
      listModels: async (id: string) => [{ id: id === factory.provider ? factory.model : selection.model }],
    },
  };
  const routes = [selection.provider];
  const seed = () => seedWebDefault(ctx, routes, selection);
  await seedWebDefault(ctx, [], selection);
  await seedWebDefault(ctx, routes, { ...selection, model: 'missing' });
  row.override = factory;
  await seed();
  row.override = {};
  currentSelection.mockReturnValueOnce(selection);
  await seed();
  providers.push({ id: factory.provider });
  await seed();
  providers.pop();
  currentSelection.mockReturnValueOnce(factory).mockReturnValueOnce(selection);
  await seed();
  expect(saveSelection).not.toHaveBeenCalled();
  await seed();
  expect(saveSelection).toHaveBeenCalledExactlyOnceWith(selection);
});
