import type { MediaEndpoint } from '../agent/config';
import { AgentError } from '../agent/constants';

export const MediaApi = {
  Transcribe: '/audio/transcriptions',
  Generate: '/images/generations',
  Edit: '/images/edits',
} as const;
type MediaApi = typeof MediaApi[keyof typeof MediaApi];

/** Only a configured endpoint may receive credentials. Do not follow redirects
 * or pass through response errors, which may quote prompts or authorization. */
export async function requestMedia(
  endpoint: MediaEndpoint, path: MediaApi, data: FormData | Record<string, unknown>, signal: AbortSignal,
): Promise<unknown> {
  const headers = new Headers();
  if (endpoint.apiKey) headers.set('Authorization', 'Bearer ' + endpoint.apiKey);
  if (!(data instanceof FormData)) headers.set('Content-Type', 'application/json');
  try {
    const response = await fetch(endpoint.baseUrl + path, {
      method: 'POST', headers, body: data instanceof FormData ? data : JSON.stringify(data),
      redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(AgentError.Provider);
    }
    const limit = path === MediaApi.Transcribe ? 256 * 1024 : 32 * 1024 * 1024;
    let length = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > limit) throw new Error(AgentError.Provider);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error(signal.aborted ? AgentError.Cancelled : AgentError.Provider);
  }
}
