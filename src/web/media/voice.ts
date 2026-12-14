import { buildPcm16WavHeader, decodeVoiceToPcm16k, IM_VOICE_TARGET_SAMPLE_RATE } from '../../main/im/imVoiceTranscription';
import type { MediaEndpoint } from '../agent/config';
import { AgentError } from '../agent/constants';
import { MediaApi, requestMedia } from './request';

const MAX_PCM = IM_VOICE_TARGET_SAMPLE_RATE * 2 * 600;

export async function transcribeRecording(endpoint: MediaEndpoint, pcm: Uint8Array, signal: AbortSignal): Promise<string> {
  if (!pcm.length || pcm.length % 2 || pcm.length > MAX_PCM) throw new Error(AgentError.InvalidInput);
  const data = new FormData();
  data.set('model', endpoint.model);
  const wav = new Uint8Array(44 + pcm.length);
  wav.set(buildPcm16WavHeader(IM_VOICE_TARGET_SAMPLE_RATE, pcm.length));
  wav.set(pcm, 44);
  data.set('file', new Blob([wav], { type: 'audio/wav' }), 'voice.wav');
  const result = await requestMedia(endpoint, MediaApi.Transcribe, data, signal) as { text?: unknown } | null;
  if (typeof result?.text !== 'string' || !result.text.trim() || result.text.length > 64000) throw new Error(AgentError.Provider);
  return result.text.trim();
}

export async function transcribeImRecording(endpoint: MediaEndpoint | undefined, attachment: {
  dataBase64: string; encodeType?: number; sampleRate?: number;
}) {
  if (!endpoint) throw new Error(AgentError.NotConfigured);
  if (attachment.dataBase64.length > 32 * 1024 * 1024) throw new Error(AgentError.InvalidInput);
  const pcm = await decodeVoiceToPcm16k(Buffer.from(attachment.dataBase64, 'base64'), attachment);
  return transcribeRecording(endpoint, pcm, AbortSignal.timeout(120_000));
}
