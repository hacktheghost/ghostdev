// Voice dictation without the DOM: which recognizer the browser has, which language it is
// asked for, and what one listening session reports. The recognizer is the browser's own
// (Web Speech API); nothing here records, stores or sends audio. Pure: runs under node
// (test/model.test.js) with a stand-in recognizer.

// What the language selector offers, besides "as the interface". BCP 47 tags.
export const SPEECH_LANGS = ['en-US', 'en-GB', 'es-ES', 'es-MX', 'es-US', 'pt-BR', 'pt-PT', 'fr-FR', 'fr-CA'];
// The variant asked for when the browser's own languages name none for an interface language.
const DEFAULT_TAG = { en: 'en-US', es: 'es-ES', pt: 'pt-BR', fr: 'fr-FR' };
const TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** The browser's recognizer class, or null: then there is no dictation and no button. */
export function recognitionClass(scope = globalThis) {
  const found = scope && (scope.SpeechRecognition || scope.webkitSpeechRecognition);
  return typeof found === 'function' ? found : null;
}

/**
 * The language to recognise. `choice` is what the user picked in the selector ('' or unknown:
 * follow the interface). Following the interface prefers the browser's own variant of it
 * ("es-MX" for a Spanish interface in a Mexican browser) over a fixed default.
 */
export function speechLang(uiLang, choice = '', browserLangs = []) {
  if (choice && TAG.test(choice)) return choice;
  const base = String(uiLang || 'en').slice(0, 2).toLowerCase();
  const own = [].concat(browserLangs || []).find((tag) => typeof tag === 'string' && TAG.test(tag) && tag.includes('-') && tag.slice(0, 2).toLowerCase() === base);
  return own || DEFAULT_TAG[base] || DEFAULT_TAG.en;
}

/** Text already in the review box plus a newly recognised phrase, with one space between. */
export function joinDictated(existing, phrase) {
  const before = String(existing ?? '');
  const added = String(phrase ?? '').replace(/\s+/g, ' ').trim();
  if (!added) return before;
  return !before || /\s$/.test(before) ? before + added : before + ' ' + added;
}

// The recognizer's error names -> what the interface explains. "no-speech" and "aborted" are
// not failures: the session just ends.
const ERRORS = {
  'not-allowed': 'denied', 'service-not-allowed': 'denied', 'audio-capture': 'nomic',
  network: 'network', 'language-not-supported': 'lang',
};
const QUIET = new Set(['no-speech', 'aborted']);

/**
 * One dictation: start() listens until stop(), cancel(), an error or the browser ending it.
 * Recognition: the class from recognitionClass(). lang(): the tag to ask for, read at each start.
 * onPhrase(text): a phrase the recognizer has settled on, once each. onChange(): state, interim
 * or error changed. Nothing is ever sent anywhere from here: the caller shows the phrases and
 * the user decides.
 */
export function createDictation({ Recognition, lang, onPhrase = () => {}, onChange = () => {} }) {
  let rec = null;      // the recognizer of the session in progress
  let state = 'idle';  // idle | listening
  let interim = '';
  let error = null;    // denied | nomic | network | lang | failed
  let taken = 0;       // settled results of this session already handed over

  function end(session) {
    if (rec !== session) return;
    rec = null;
    state = 'idle';
    interim = '';
    onChange();
  }

  function start() {
    if (rec || !Recognition) return false;
    const session = new Recognition();
    rec = session;
    taken = 0;
    interim = '';
    error = null;
    session.lang = lang();
    session.continuous = true;      // until stopped, not until the first pause
    session.interimResults = true;  // words show while they are spoken
    session.maxAlternatives = 1;
    session.onresult = (event) => {
      if (rec !== session) return;
      const results = event.results || [];
      let pending = '';
      for (let i = 0; i < results.length; i++) {
        const text = results[i] && results[i][0] ? String(results[i][0].transcript || '') : '';
        if (!results[i].isFinal) pending += text;
        else if (i >= taken) {
          taken = i + 1;
          if (text.trim()) onPhrase(text.replace(/\s+/g, ' ').trim());
        }
      }
      interim = pending.replace(/\s+/g, ' ').trim();
      onChange();
    };
    session.onerror = (event) => {
      if (rec !== session) return;
      const name = event && event.error;
      if (!QUIET.has(name)) error = ERRORS[name] || 'failed';
      onChange();
    };
    session.onend = () => end(session);
    try {
      session.start();
    } catch (e) {
      rec = null;
      error = 'failed';
      onChange();
      return false;
    }
    state = 'listening';
    onChange();
    return true;
  }

  // Lets the recognizer finish the phrase in progress; its "end" event closes the session.
  function stop() {
    if (!rec) return;
    try { rec.stop(); } catch (e) { end(rec); }
  }

  // Drops the session at once: what it still reports is ignored.
  function cancel() {
    const session = rec;
    if (!session) return;
    rec = null;
    state = 'idle';
    interim = '';
    session.onresult = session.onerror = session.onend = null;
    try { session.abort(); } catch (e) { /* already over */ }
    onChange();
  }

  return {
    start, stop, cancel,
    get state() { return state; },
    get interim() { return interim; },
    get error() { return error; },
  };
}
