import type { MessageSpeechBridge } from '../../shared/cowork/messageSpeech';
import {
  LANGUAGE_TTS_MAX_CHARS, LanguageToolCode, type LanguageToolEvent, LanguageToolEventType,
} from '../../shared/desktopCompanion/languageTools';

const unavailable = { success: false, code: LanguageToolCode.Unavailable };

function localVoice(voices: SpeechSynthesisVoice[], text: string) {
  const local = voices.filter(voice => voice.localService === true);
  const language = /[\u3040-\u30ff]/.test(text) ? 'ja' : /[\u4e00-\u9fff]/.test(text) ? 'zh'
    : /[\uac00-\ud7af]/.test(text) ? 'ko' : /[a-z]/i.test(text) ? 'en' : navigator.language.split('-')[0];
  return local.find(voice => voice.lang.toLowerCase().split(/[-_]/)[0] === language)
    ?? local.find(voice => voice.default) ?? local[0];
}

// Chromium may not populate its voice list until the first call to getVoices.
async function voicesFor(synth: SpeechSynthesis, signal: AbortSignal) {
  const voices = synth.getVoices();
  if (voices.some(voice => voice.localService === true)) return voices;
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      synth.removeEventListener('voiceschanged', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    synth.addEventListener('voiceschanged', finish);
    signal.addEventListener('abort', finish);
  });
  return synth.getVoices();
}

function* phrases(text: string) {
  let current = '';
  for (const letter of text) {
    current += letter;
    if (current.length >= 180 || (current.length >= 70 && /[。！？.!?\n]/.test(letter))) {
      if (current.trim()) yield current;
      current = '';
    }
  }
  if (current.trim()) yield current;
}

/** A browser voice is usable only when explicitly declared local. Never
 * invoke speechSynthesis with the unspecified (possibly networked) default. */
export function createMessageSpeech(): MessageSpeechBridge {
  const events = new Set<(event: LanguageToolEvent) => void>();
  const resets = new Set<(id: string) => void>();
  let active: { id: string; cancel: () => void } | undefined;
  function reset() {
    if (!active) return;
    const current = active;
    active = undefined;
    current.cancel();
    resets.forEach(callback => callback(current.id));
  }

  return {
    localPlayback: true,
    async start({ requestId, text, sessionId, messageId }) {
      if (!requestId || !sessionId || !messageId || !text.trim()) return { success: false, code: LanguageToolCode.InvalidInput };
      if (text.length > LANGUAGE_TTS_MAX_CHARS) return { success: false, code: LanguageToolCode.TooLong };
      const synth = window.speechSynthesis;
      if (!synth || !window.SpeechSynthesisUtterance || document.hidden) return unavailable;
      reset();
      const controller = new AbortController();
      const { signal } = controller;
      let speaking = false;
      active = { id: requestId, cancel: () => {
        controller.abort();
        if (speaking) synth.cancel();
      } };
      document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); }, { signal });
      window.addEventListener('pagehide', reset, { signal });
      const voice = localVoice(await voicesFor(synth, signal), text);
      if (signal.aborted || !voice) {
        if (!signal.aborted) { active = undefined; controller.abort(); }
        return unavailable;
      }
      const chunks = phrases(text);
      const fail = () => {
        if (signal.aborted) return;
        events.forEach(callback => callback({ requestId, type: LanguageToolEventType.Error, code: LanguageToolCode.Unavailable }));
        if (!signal.aborted) reset();
      };
      const speak = () => {
        if (signal.aborted) return;
        const next = chunks.next();
        if (next.done) { speaking = false; reset(); return; }
        try {
          const utterance = new window.SpeechSynthesisUtterance(next.value);
          utterance.voice = voice;
          utterance.lang = voice.lang;
          utterance.onend = speak;
          utterance.onerror = fail;
          speaking = true;
          synth.speak(utterance);
        } catch { fail(); }
      };
      speak();
      return { success: true };
    },
    async stop(id) { if (active?.id === id) reset(); },
    onEvent(callback) { events.add(callback); return () => { events.delete(callback); }; },
    onReset(callback) { resets.add(callback); return () => { resets.delete(callback); }; },
  };
}
