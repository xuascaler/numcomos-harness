import { expect, test, vi } from 'vitest';

import { MediaGenerationAction as Action, MediaGenerationTool as Tool } from '../../main/mediaGenerationPolicy';
import { Media as M, type MediaModel,MediaProtocol as P } from '../../shared/localWeb/media';
import { managedProvider } from './managed';

const model: MediaModel = { id: 'published', label: 'Design', model: 'v1', revision: 3, micros: 50000,
  reference: false, kind: M.Video, protocol: P.Video, seconds: 5 };
const context = { agentId: 'agent', coworkSessionId: 'session', callId: 'call' };

test('managed tools expose only published media, approve a fixed quote and reuse the request id', async () => {
  const request = vi.fn(async () => ({ ids: ['first', 'second'] }));
  const approve = vi.fn(async () => false);
  const tool = managedProvider({ models: () => [model], request },
    { cwd: '.', signal: new AbortController().signal, approve });
  expect(tool.listDescriptors().map(item => item.name)).toEqual([Tool.Video]);
  const submit = () => tool.execute(Tool.Video, { prompt: 'a forest', n: 2 }, context);
  expect(await submit()).toMatchObject({ isError: true });
  expect(request).not.toHaveBeenCalled();
  expect(approve).toHaveBeenCalledWith(Tool.Video, expect.stringContaining('$0.10'));
  approve.mockResolvedValue(true);
  await submit();
  await submit();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith('', expect.any(AbortSignal), {
    action: M.Create, prompt: 'a forest', request: expect.any(String), reference: undefined,
    models: [{ id: model.id, revision: 3 }, { id: model.id, revision: 3 }],
  });
  expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
  await tool.execute(Tool.Video, { action: Action.List }, context);
  await tool.execute(Tool.Video, { prompt: 'invalid', image: 'private-file.png' }, context);
  await tool.execute(Tool.Image, { prompt: 'invalid' }, context);
  expect(request).toHaveBeenCalledTimes(2);
});
test('an aborted turn cannot send a charge after interactive confirmation', async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => ({ ids: [] }));
  const tool = managedProvider({ models: () => [model], request }, {
    cwd: '.', signal: controller.signal, approve: async () => {
      controller.abort();
      return true;
    },
  });
  expect(await tool.execute(Tool.Video, { prompt: 'a lake' }, context)).toMatchObject({ isError: true });
  expect(request).not.toHaveBeenCalled();
});
