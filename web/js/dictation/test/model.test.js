// Voice dictation against a stand-in recognizer: what is handed over, when, and what is not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPEECH_LANGS, createDictation, joinDictated, recognitionClass, speechLang } from '../model.js';
import strings from '../i18n.js';

// What the model uses of the Web Speech API. The test plays the browser's part through emit().
class FakeRecognition {
  static made = [];
  constructor() { this.calls = []; FakeRecognition.made.push(this); }
  start() { this.calls.push('start'); }
  stop() { this.calls.push('stop'); this.onend?.(); }
  abort() { this.calls.push('abort'); this.onend?.(); }
}
const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
const results = (...list) => ({ results: list.map(([text, final]) => result(text, final)) });

function session(overrides = {}) {
  FakeRecognition.made = [];
  const phrases = [];
  let changes = 0;
  const dictation = createDictation({
    Recognition: FakeRecognition, lang: () => 'es-MX', onPhrase: (text) => phrases.push(text), onChange: () => { changes++; }, ...overrides,
  });
  return { dictation, phrases, changes: () => changes, rec: () => FakeRecognition.made[FakeRecognition.made.length - 1] };
}

test('the recognizer is the browser’s own, or there is none', () => {
  class Standard {}
  class Prefixed {}
  assert.equal(recognitionClass({ SpeechRecognition: Standard, webkitSpeechRecognition: Prefixed }), Standard);
  assert.equal(recognitionClass({ webkitSpeechRecognition: Prefixed }), Prefixed);
  assert.equal(recognitionClass({}), null);
  assert.equal(recognitionClass({ SpeechRecognition: 'yes' }), null);
  assert.equal(recognitionClass(null), null);
});

test('the language follows the interface unless one was chosen', () => {
  assert.equal(speechLang('es'), 'es-ES');
  assert.equal(speechLang('pt'), 'pt-BR');
  assert.equal(speechLang('fr'), 'fr-FR');
  assert.equal(speechLang('en'), 'en-US');
  assert.equal(speechLang('xx'), 'en-US');
  // The browser's own variant of the interface language wins over the default one.
  assert.equal(speechLang('es', '', ['en-US', 'es-MX', 'es']), 'es-MX');
  assert.equal(speechLang('es', '', ['es', 'en-GB']), 'es-ES');
  assert.equal(speechLang('en', '', ['fr-CA', 'en-GB']), 'en-GB');
  // A choice wins over both; a broken one is ignored.
  assert.equal(speechLang('es', 'fr-CA', ['es-MX']), 'fr-CA');
  assert.equal(speechLang('es', 'not a tag', ['es-MX']), 'es-MX');
  assert.equal(speechLang('es', '<script>'), 'es-ES');
  for (const tag of SPEECH_LANGS) assert.equal(speechLang('en', tag), tag);
});

test('phrases join the review text with one space', () => {
  assert.equal(joinDictated('', 'hola mundo'), 'hola mundo');
  assert.equal(joinDictated('fix the', ' header  colour '), 'fix the header colour');
  assert.equal(joinDictated('line one\n', 'line two'), 'line one\nline two');
  assert.equal(joinDictated('kept', '   '), 'kept');
  assert.equal(joinDictated(null, 'x'), 'x');
});

test('a session is configured, started once, and reports listening', () => {
  const { dictation, rec, changes } = session();
  assert.equal(dictation.state, 'idle');
  assert.equal(dictation.start(), true);
  assert.equal(dictation.state, 'listening');
  assert.deepEqual(rec().calls, ['start']);
  assert.equal(rec().lang, 'es-MX');
  assert.equal(rec().continuous, true);
  assert.equal(rec().interimResults, true);
  assert.equal(dictation.start(), false, 'no second recognizer while one listens');
  assert.equal(FakeRecognition.made.length, 1);
  assert.ok(changes() >= 1);
});

test('interim words are shown, settled phrases are handed over once each', () => {
  const { dictation, phrases, rec } = session();
  dictation.start();
  rec().onresult(results(['cambia el', false]));
  assert.equal(dictation.interim, 'cambia el');
  assert.deepEqual(phrases, []);
  rec().onresult(results(['cambia el  color', true]));
  assert.deepEqual(phrases, ['cambia el color']);
  assert.equal(dictation.interim, '');
  // The browser repeats the whole list on every event: the settled one is not handed over again.
  rec().onresult(results(['cambia el  color', true], ['del', false], [' botón', false]));
  assert.deepEqual(phrases, ['cambia el color']);
  assert.equal(dictation.interim, 'del botón');
  rec().onresult(results(['cambia el  color', true], ['del botón', true], ['', true]));
  assert.deepEqual(phrases, ['cambia el color', 'del botón']);
});

test('stop lets the recognizer finish; a new session counts its results from zero', () => {
  const { dictation, phrases, rec } = session();
  dictation.start();
  rec().onresult(results(['uno', true]));
  dictation.stop();
  assert.deepEqual(rec().calls, ['start', 'stop']);
  assert.equal(dictation.state, 'idle');
  assert.equal(dictation.start(), true);
  assert.equal(FakeRecognition.made.length, 2);
  rec().onresult(results(['dos', true]));
  assert.deepEqual(phrases, ['uno', 'dos']);
});

test('cancel drops the session: nothing it reports afterwards gets through', () => {
  const { dictation, phrases, rec } = session();
  dictation.start();
  const old = rec();
  const { onresult } = old;
  rec().onresult(results(['secreto', false]));
  dictation.cancel();
  assert.deepEqual(old.calls, ['start', 'abort']);
  assert.equal(dictation.state, 'idle');
  assert.equal(dictation.interim, '');
  assert.equal(old.onresult, null);
  onresult(results(['secreto', true])); // a late event of the dropped session
  assert.deepEqual(phrases, []);
  dictation.cancel(); // nothing to cancel: no error
});

test('errors are named for the interface; silence and aborting are not errors', () => {
  const cases = { 'not-allowed': 'denied', 'service-not-allowed': 'denied', 'audio-capture': 'nomic', network: 'network', 'language-not-supported': 'lang', 'bad-grammar': 'failed' };
  for (const [name, expected] of Object.entries(cases)) {
    const { dictation, rec } = session();
    dictation.start();
    rec().onerror({ error: name });
    assert.equal(dictation.error, expected, name);
    rec().onend();
    assert.equal(dictation.state, 'idle');
    assert.equal(dictation.error, expected, 'the reason stays after the session ended');
    dictation.start();
    assert.equal(dictation.error, null, 'a new session starts clean');
  }
  for (const name of ['no-speech', 'aborted']) {
    const { dictation, rec } = session();
    dictation.start();
    rec().onerror({ error: name });
    assert.equal(dictation.error, null, name);
  }
});

test('a recognizer that refuses to start, or a browser without one, fails without throwing', () => {
  class Refuses extends FakeRecognition { start() { throw new Error('InvalidStateError'); } }
  const { dictation } = session({ Recognition: Refuses });
  assert.equal(dictation.start(), false);
  assert.equal(dictation.error, 'failed');
  assert.equal(dictation.state, 'idle');
  const none = session({ Recognition: null }).dictation;
  assert.equal(none.start(), false);
  assert.equal(none.state, 'idle');
  none.stop();
  none.cancel();
});

test('the model has no way to send anything: it only reads the recognizer', () => {
  const { dictation, rec } = session();
  dictation.start();
  rec().onresult(results(['hola', true]));
  dictation.stop();
  // Everything it ever called on the recognizer.
  assert.deepEqual(rec().calls, ['start', 'stop']);
  assert.deepEqual(Object.keys(dictation).sort(), ['cancel', 'error', 'interim', 'start', 'state', 'stop']);
});

test('every string exists in the four languages, with the same placeholders', () => {
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    const marks = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
    for (const text of row) {
      assert.ok(typeof text === 'string' && text.trim(), key);
      assert.equal(marks(text), marks(row[0]), key);
    }
  }
  for (const tag of SPEECH_LANGS) assert.ok(strings['dict_lang_' + tag], tag);
});
