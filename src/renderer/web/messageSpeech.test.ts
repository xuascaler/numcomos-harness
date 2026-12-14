import { afterEach, expect, test, vi } from 'vitest';

import { LanguageToolCode } from '../../shared/desktopCompanion/languageTools';
import { createMessageSpeech } from './messageSpeech';

const request = { requestId: 'test', sessionId: 'session', messageId: 'message', text: '朗读测试。' };
const remote = { lang: 'zh-CN', default: true, localService: false };
const local = { lang: 'zh-CN', default: false, localService: true };
function browser(voices: typeof local[]) {
  const synth = Object.assign(new EventTarget(), { getVoices: () => voices, speak: vi.fn(), cancel: vi.fn() });
  const page = Object.assign(new EventTarget(), {
    speechSynthesis: synth, SpeechSynthesisUtterance: class { constructor(readonly text: string) {} },
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  return synth;
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('only local voices are used, cancellation is scoped and stale events cannot interrupt another message', async () => {
  const synth = browser([remote, local]);
  const service = createMessageSpeech();
  const reset = vi.fn();
  service.onReset(reset);
  expect((await service.start(request)).success).toBe(true);
  const first = synth.speak.mock.calls[0][0];
  expect(first.voice).toBe(local);
  await service.start({ ...request, requestId: 'next' });
  expect(synth.cancel).toHaveBeenCalledTimes(1);
  first.onend();
  await service.stop(request.requestId);
  expect(reset).toHaveBeenCalledTimes(1);
  synth.speak.mock.calls[1][0].onend();
  expect(reset).toHaveBeenLastCalledWith('next');
  expect(synth.cancel).toHaveBeenCalledTimes(1);
});

test('a browser without local voices returns unavailable and never hands the text to a remote voice', async () => {
  vi.useFakeTimers();
  const synth = browser([remote]);
  const service = createMessageSpeech();
  const result = service.start(request);
  await vi.advanceTimersByTimeAsync(1100);
  expect(await result).toEqual({ success: false, code: LanguageToolCode.Unavailable });
  expect(synth.speak).not.toHaveBeenCalled();
  vi.stubGlobal('window', {});
  expect(await service.start(request)).toEqual({ success: false, code: LanguageToolCode.Unavailable });
});
