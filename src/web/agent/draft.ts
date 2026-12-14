import { generateAgentDraft } from '../../main/libs/agentDraftGenerator';
import { AgentDraftErrorCode, type GenerateAgentDraftRequest } from '../../shared/agent/draft';
import { buildWebProviders, defaultModelRef, type ModelConfig, resolveWebModel } from './config';
import type { AgentOptions } from './store';

export function agentDraftResponse(input: GenerateAgentDraftRequest, config: ModelConfig, options: AgentOptions, signal: AbortSignal) {
  const ref = defaultModelRef(config);
  const { provider, model } = resolveWebModel(config, ref);
  const current = buildWebProviders(config, [ref]).providers.find(entry => entry.id === provider);
  const selected = current?.models.find(entry => entry.id === model);
  if (!current || !selected) return Response.json({ result: { success: false, errorCode: AgentDraftErrorCode.NoModel } });
  if (input.workingDirectory) {
    const valid = options.resolveCwd?.(input.workingDirectory);
    if (!valid) throw new TypeError('Invalid directory');
    input.workingDirectory = valid;
  }
  const encoder = new TextEncoder();
  const controller = new AbortController();
  const abort = AbortSignal.any([signal, controller.signal]);
  return new Response(new ReadableStream({
    async start(stream) {
      const send = (value: unknown) => {
        if (!abort.aborted) stream.enqueue(encoder.encode(JSON.stringify(value) + '\n'));
      };
      try {
        const result = await generateAgentDraft(input, {
          signal: abort,
          resolveModel: () => ({ target: { model, providerName: provider, baseUrl: selected.baseURL || current.baseURL,
            apiKey: current.apiKey || '', api: selected.api || current.api } }),
          onProgress: preview => send({ preview }),
        });
        send({ result });
      } catch { send({ result: { success: false, errorCode: AgentDraftErrorCode.RequestFailed } }); }
      finally { if (!controller.signal.aborted) stream.close(); }
    },
    cancel: () => controller.abort(),
  }), { headers: { 'Content-Type': 'application/x-ndjson' } });
}
