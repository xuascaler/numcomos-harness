import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, test, vi } from 'vitest';

import { buildPcm16WavHeader, WeixinVoiceEncodeType } from '../../main/im/imVoiceTranscription';
import { MediaGenerationAction } from '../../main/mediaGenerationPolicy';
import { MediaDeliveryStatus } from '../../shared/media/constants';
import { publicModelConfig, updateConfig } from '../agent/config';
import { AgentError } from '../agent/constants';
import { IMAGE_TOOL, imageProvider } from './image';
import { MediaApi } from './request';
import { transcribeImRecording, transcribeRecording } from './voice';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const provider = { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-test-key' };
const voice = { baseUrl: 'https://audio.invalid/v1', apiKey: 'fixture-voice-key', model: 'asr' };
const config = () => updateConfig({
  model: 'chat', defaultProvider: 'custom_0', providers: { custom_0: { ...provider, models: [{ id: 'chat' }] } },
  media: { image: { model: 'art', provider: 'custom_0' }, voice },
});
afterEach(() => vi.unstubAllGlobals());

test('media configuration reuses a provider or binds a dedicated key to a single endpoint', () => {
  const original = config();
  const view = publicModelConfig(original);
  expect(JSON.stringify(view)).not.toContain(provider.apiKey);
  expect(JSON.stringify(view)).not.toContain(voice.apiKey);
  expect(updateConfig({ ...view }, original).media).toEqual(original.media);
  expect(updateConfig({ model: 'chat', defaultProvider: 'custom_0' }, original).media).toEqual(original.media);
  expect(() => updateConfig({ ...view, media: { voice: { ...view.media?.voice, baseUrl: provider.baseUrl } } }, original)).toThrow();
  expect(() => updateConfig({ ...view, media: { image: { model: 'test', provider: 'missing' } } }, original)).toThrow();
});

test('microphone and IM audio become WAV uploads only to the configured transcription endpoint', async () => {
  const pcm = new Uint8Array(16000);
  const wav = Buffer.concat([buildPcm16WavHeader(16000, pcm.length), pcm]);
  const network = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(voice.baseUrl + MediaApi.Transcribe);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + voice.apiKey);
    const form = init.body as FormData;
    expect(form.get('model')).toBe(voice.model);
    const file = form.get('file') as File;
    expect(file.type).toBe('audio/wav');
    expect(Buffer.from(await file.arrayBuffer()).equals(wav)).toBe(true);
    return Response.json({ text: '  hello  ' });
  });
  vi.stubGlobal('fetch', network);
  const signal = new AbortController().signal;
  expect(await transcribeRecording(voice, pcm, signal)).toBe('hello');
  expect(await transcribeImRecording(voice, { dataBase64: wav.toString('base64') })).toBe('hello');
  expect(await transcribeImRecording(voice, {
    dataBase64: Buffer.from(pcm).toString('base64'), encodeType: WeixinVoiceEncodeType.Pcm, sampleRate: 16000,
  })).toBe('hello');
  await expect(transcribeRecording(voice, new Uint8Array(1), signal)).rejects.toThrow(AgentError.InvalidInput);
  await expect(transcribeImRecording(undefined, { dataBase64: '' })).rejects.toThrow(AgentError.NotConfigured);
  expect(network).toHaveBeenCalledTimes(3);
});

test('the original DSH image tool validates approval and saves generated and edited images safely', async ({ onTestFinished }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'web-image-tool-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const network = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + provider.apiKey);
    expect(init.redirect).toBe('error');
    if (url === provider.baseUrl + MediaApi.Generate) {
      expect(JSON.parse(String(init.body))).toEqual({ model: 'art', prompt: 'create' });
    } else {
      expect(url).toBe(provider.baseUrl + MediaApi.Edit);
      const form = init.body as FormData;
      expect(form.get('prompt')).toBe('edit');
      expect(Buffer.from(await (form.get('image') as File).arrayBuffer()).toString('base64')).toBe(png);
    }
    return Response.json({ data: [{ b64_json: png }] });
  });
  vi.stubGlobal('fetch', network);
  const approve = vi.fn(async () => true);
  const tool = imageProvider(config().media!.image!, {
    cwd, signal: new AbortController().signal, approve,
    attachments: [{ name: 'attached.png', mimeType: 'image/png', base64Data: png }],
  });
  const execute = (args: Record<string, unknown>) => tool.execute(IMAGE_TOOL, args, {
    agentId: 'main', coworkSessionId: 'sandbox', callId: 'fixture',
  });
  expect(tool.listDescriptors().map(item => item.name)).toEqual([IMAGE_TOOL]);
  await execute({ action: MediaGenerationAction.List });
  approve.mockResolvedValueOnce(false);
  expect(await execute({ prompt: 'create' })).toMatchObject({ isError: true });
  expect(await execute({ prompt: 'edit', image: '../unsafe.png' })).toMatchObject({ isError: true });
  expect(await execute({ prompt: 'edit', image: 'https://example.test/' })).toMatchObject({ isError: true });
  expect(network).not.toHaveBeenCalled();
  expect(await execute({ prompt: 'create', filename: '../unsafe.png' })).toMatchObject({ details: { deliveryStatus: MediaDeliveryStatus.Saved } });
  writeFileSync(join(cwd, 'source.png'), Buffer.from(png, 'base64'));
  for (const image of ['source.png', 'attached.png']) {
    expect(await execute({ prompt: 'edit', image })).toMatchObject({ details: { deliveryStatus: MediaDeliveryStatus.Saved } });
  }
  expect(network).toHaveBeenCalledTimes(3);
  const files = readdirSync(cwd);
  expect(files).toHaveLength(4);
  for (const file of files) expect(readFileSync(join(cwd, file)).toString('base64')).toBe(png);
});
