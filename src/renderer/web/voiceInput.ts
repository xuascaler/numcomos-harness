import { TRANSCRIBE_ROUTE } from '../../shared/localWeb/models';
import { i18nService } from '../services/i18n';
import { AsrClientError, type RealtimeVoiceInputSession, VOICE_INPUT_MAX_RECORDING_MS } from '../services/voiceInput';
import { startRealtimeVoiceRecording } from '../services/voiceInput/realtimeAudioRecorder';
import { apiJson } from './api';
import { getWebModel } from './modelStore';

/** OpenAI-compatible transcription accepts a complete file. Reuse the same
 * desktop recorder, microphone permission flow and draft/session lifecycle. */
export async function recordLocally(): Promise<RealtimeVoiceInputSession> {
  if (!getWebModel()?.media?.voice) throw new AsrClientError(i18nService.t('webVoiceSetup'));
  const controller = new AbortController();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const recorder = await startRealtimeVoiceRecording({
    chunkIntervalMillis: 200,
    onPcmChunk: chunk => chunks.push(new Uint8Array(chunk)),
  });
  return {
    maxSessionSeconds: VOICE_INPUT_MAX_RECORDING_MS / 1000,
    // Daily quotas belong to the official ASR service only.
    quota: { usedSecondsToday: 0, limitSecondsToday: Number.MAX_SAFE_INTEGER, remainingSecondsToday: Number.MAX_SAFE_INTEGER },
    getConsumedSeconds: () => 0,
    cancel() { controller.abort(); recorder.cancel(); chunks.length = 0; },
    async stop() {
      await recorder.stop();
      const body = new Blob(chunks, { type: 'application/octet-stream' });
      chunks.length = 0;
      try {
        const { text } = await apiJson<{ text: string }>(TRANSCRIBE_ROUTE, {
          method: 'POST', body, signal: controller.signal,
        });
        return text;
      } catch {
        throw new AsrClientError(i18nService.t('voiceInputRecognitionFailed'));
      }
    },
  };
}
