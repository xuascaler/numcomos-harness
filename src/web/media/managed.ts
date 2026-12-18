import { createHash, randomUUID } from 'node:crypto';

import type { HostToolProvider } from '../../main/libs/dsh/dshHostBridgeWiring';
import { MediaGenerationAction as Action, MediaGenerationTool as Tool } from '../../main/mediaGenerationPolicy';
import { sniffImageMimeType } from '../../shared/cowork/imageAttachments';
import { Media as M, mediaCost,type MediaFeed, type MediaModel } from '../../shared/localWeb/media';
import { loadReference } from './image';

export type ManagedMedia = {
  models: () => MediaModel[];
  request: (query: string, signal: AbortSignal, body?: object) => Promise<MediaFeed | { ids: string[] }>;
};
export const isMediaTool = (name: string) => name === Tool.Image || name === Tool.Video;

type Turn = Parameters<typeof loadReference>[0] & { approve: (name: string, details: string) => Promise<boolean> };
function answer(value: unknown, isError = false) {
  return { isError, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export function managedProvider(service: ManagedMedia, turn: Turn): HostToolProvider {
  const models = service.models();
  const tools = [Tool.Image, Tool.Video].filter(tool =>
    models.some(model => model.kind === (tool === Tool.Image ? M.Image : M.Video)));
  return {
    listDescriptors: () => tools.map(name => ({
      name, description: 'Use the enterprise media studio. List approved models, generate on explicit request, or check an existing job. Return job IDs to the user. Do not resubmit. The user can preview and download in the media studio.',
      inputSchema: { type: 'object', properties: {
        action: { type: 'string', enum: Object.values(Action) },
        model: { type: 'string', description: 'Use an ID from list.' },
        prompt: { type: 'string', maxLength: M.MaxPrompt },
        image: { type: 'string', description: 'One local or attached reference image filename.' },
        n: { type: 'integer', minimum: 1, maximum: M.Batch },
        taskId: { type: 'string' },
      } },
    })),
    async execute(name, args, context) {
      const kind = name === Tool.Image ? M.Image : M.Video;
      const entries = models.filter(model => model.kind === kind);
      const signal = context.signal ? AbortSignal.any([context.signal, turn.signal]) : turn.signal;
      const action = args.action ?? Action.Generate;
      if (!isMediaTool(name) || !entries.length) return answer('Tool unavailable', true);
      if (action === Action.List) return answer(entries);
      try {
        signal.throwIfAborted();
        if (action === Action.Status || action === Action.Cancel) {
          if (typeof args.taskId !== 'string' || !args.taskId) return answer('Provide a job id', true);
          const feed = await service.request('?id=' + encodeURIComponent(args.taskId), signal) as MediaFeed;
          const job = feed.jobs[0];
          if (job?.kind !== kind) return answer('Unknown job', true);
          if (action === Action.Status) return answer({ id: job.id, status: job.status, progress: job.progress });
          if (job.status !== M.Queued || !await turn.approve(name, JSON.stringify({ action, id: job.id }))) {
            return answer('Cancellation declined or no longer queued', true);
          }
          return answer(await service.request('', signal, { action: M.Cancel, id: job.id, queuedOnly: true }));
        }
        const matching = args.model ? entries.filter(item => item.id === args.model || item.model === args.model) : entries.slice(0,1);
        const model = matching[0];
        const n = args.n ?? 1;
        const prompt = typeof args.prompt === 'string' && args.prompt.trim();
        if (action !== Action.Generate || !prompt || prompt.length > M.MaxPrompt || matching.length !== 1 ||
          typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > M.Batch || args.images !== undefined ||
          (args.image !== undefined && (!model.reference || typeof args.image !== 'string' || !args.image))) {
          return answer('Check model ID, prompt, count and optional reference', true);
        }
        if (!await turn.approve(name, JSON.stringify({ provider: model.label, model: model.model, prompt,
          image: args.image, n, seconds: model.seconds, total: mediaCost(model.micros * n) }))) return answer('Declined', true);
        signal.throwIfAborted();
        let reference: string | undefined;
        if (typeof args.image === 'string') {
          const bytes = await loadReference(turn, args.image);
          const mime = sniffImageMimeType(bytes);
          if (!mime || bytes.length > M.MaxSource) return answer('Invalid reference image', true);
          reference = 'data:' + mime + ';base64,' + bytes.toString('base64');
        }
        const key = context.callId ? createHash('sha256').update(JSON.stringify([context.coworkSessionId,
          context.sessionId, context.callId])).digest('hex').slice(0,32) : '';
        const request = key ? [key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20)].join('-') : randomUUID();
        return answer(await service.request('', signal, { action: M.Create, request, reference, prompt,
          models: Array.from({ length: n }, () => ({ id: model.id, revision: model.revision })) }));
      } catch {
        return answer('Request unconfirmed. Check existing tasks in the enterprise media studio before retrying.', true);
      }
    },
  };
}
