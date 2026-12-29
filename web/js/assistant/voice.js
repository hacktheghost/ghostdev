// Ghost's ears and voice, both the browser's own: the Web Speech API recognizer (through the
// dictation model) and speechSynthesis. No audio is recorded, stored or sent by ghostdev; the
// recognizer of some browsers sends it to their vendor's speech service (docs/assistant.md).
// The optional level meter reads the microphone in this page only to draw a ripple.
import { createDictation, joinDictated, recognitionClass, speechLang } from '../dictation/model.js';
import { lang } from '../i18n/index.js';
import { micLevel, voiceSupport } from './model.js';

const LANG_KEY = 'ghost.dev.dictation.lang'; // the choice made in the dictation box
const STOP_WAIT_MS = 1500;                   // a recognizer that does not end after stop()
const PULSE = 0.75;                          // the level shown for a word heard, without a meter

function chosenLang() {
  try { return localStorage.getItem(LANG_KEY) || ''; } catch (e) { return ''; }
}
/** The language asked of the recognizer and of the voice: the interface's, or the user's choice. */
export const voiceLang = () => speechLang(lang(), chosenLang(), navigator.languages || [navigator.language]);

export const support = () => voiceSupport(window);

/**
 * One listener. start() listens; stop() lets the phrase in progress finish and then calls
 * onDone(text) with everything heard ('' when nothing was); cancel() drops it.
 * onChange(): listening, text, error or level changed. meter(): whether to read the level.
 */
export function createListener({ onChange = () => {}, onDone = () => {}, meter = () => false } = {}) {
  let dictation = null; // of the session in progress, or of the last one
  let heard = '';
  let interim = '';
  let level = 0;
  let stopping = null; // timer while waiting for the recognizer to end
  let active = false;  // between start() and the end of the session
  let audio = null;    // { stream, context, frame }
  let decay = null;

  function finish(done) {
    if (!active) return;
    active = false;
    clearTimeout(stopping);
    stopping = null;
    stopMeter();
    const text = joinDictated(heard, interim).trim();
    heard = interim = '';
    level = 0;
    onChange();
    if (done) onDone(text);
  }

  // Made for each session: the recognizer is looked for when it is needed, not when the page loads.
  const listen = () => { const made = createDictation({
    Recognition: recognitionClass(window),
    lang: voiceLang,
    onPhrase: (phrase) => { heard = joinDictated(heard, phrase); },
    onChange: () => {
      if (made !== dictation) return;
      if (dictation.state === 'listening') {
        if (dictation.interim !== interim && !audio) pulse();
        interim = dictation.interim;
        onChange();
      } else if (active) finish(!dictation.error); // ended by stop(), by silence, or by an error
      else onChange();
    },
  }); return made; };

  // Without a meter the ripple still answers to speech: a bump for each word, fading out.
  function pulse() {
    level = PULSE;
    clearInterval(decay);
    decay = setInterval(() => {
      level *= 0.8;
      if (level < 0.03) { level = 0; clearInterval(decay); decay = null; }
      onChange();
    }, 90);
  }

  // The level of the microphone, only where it was already allowed (never a second question)
  // and never on touch devices, where a second reader can take the microphone from the recognizer.
  async function startMeter() {
    if (!meter() || audio || !navigator.mediaDevices?.getUserMedia || !window.matchMedia?.('(pointer: fine)').matches) return;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context || !navigator.permissions?.query) return;
    try {
      const granted = await navigator.permissions.query({ name: 'microphone' });
      if (granted.state !== 'granted' || !active) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active) { stream.getTracks().forEach((track) => track.stop()); return; }
      const context = new Context();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      context.createMediaStreamSource(stream).connect(analyser); // to nothing else: not played, not kept
      const samples = new Uint8Array(analyser.fftSize);
      audio = { stream, context, frame: 0 };
      const tick = () => {
        if (!audio) return;
        analyser.getByteTimeDomainData(samples);
        const next = micLevel(samples, level);
        if (Math.abs(next - level) > 0.01) { level = next; onChange(); }
        audio.frame = requestAnimationFrame(tick);
      };
      tick();
    } catch (e) { /* no meter: the ripple follows the words instead */ }
  }
  function stopMeter() {
    clearInterval(decay);
    decay = null;
    if (!audio) return;
    cancelAnimationFrame(audio.frame);
    audio.stream.getTracks().forEach((track) => track.stop());
    audio.context.close().catch(() => {});
    audio = null;
  }

  return {
    get supported() { return !!recognitionClass(window); },
    start() {
      if (active || !recognitionClass(window)) return false;
      heard = interim = '';
      dictation = listen();
      active = true; // before the recognizer's first word about itself
      if (!dictation.start()) { active = false; onChange(); return false; }
      startMeter();
      onChange();
      return true;
    },
    stop() {
      if (!active || stopping) return;
      // The timer first: a recognizer may say it has ended before stop() returns.
      const session = dictation;
      stopping = setTimeout(() => { stopping = null; if (!active || dictation !== session) return; session.cancel(); finish(true); }, STOP_WAIT_MS);
      session.stop();
    },
    cancel() {
      if (!active) return;
      dictation.cancel();
      finish(false);
    },
    get listening() { return active; },
    get text() { return joinDictated(heard, interim).trim(); },
    get error() { return active || !dictation ? null : dictation.error; },
    get level() { return level; },
  };
}

/** Reads text aloud with the browser's own voice. onChange(): started or stopped. */
export function createSpeaker({ onChange = () => {} } = {}) {
  const synth = support().synthesis ? window.speechSynthesis : null;
  let current = null;
  const end = (utterance) => { if (current === utterance) { current = null; onChange(); } };
  return {
    supported: !!synth,
    speak(text) {
      if (!synth || !text) return false;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = voiceLang();
      utterance.onend = () => end(utterance);
      utterance.onerror = () => end(utterance);
      current = utterance;
      try { synth.speak(utterance); } catch (e) { current = null; return false; }
      onChange();
      return true;
    },
    stop() {
      if (!synth) return;
      const was = current;
      current = null;
      synth.cancel();
      if (was) onChange();
    },
    get speaking() { return !!current; },
  };
}
