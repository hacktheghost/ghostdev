// Text from a phone's keyboard, as bytes for the terminal.
//
// A phone's keyboard does not press keys: it edits a text field. It composes a word letter by
// letter and may replace it at the end (prediction, autocorrection), inserts whole words
// (swiping, suggestions), and deletes by shortening the field. xterm.js 5 reads that from key
// events and composition ends: a composed word reaches the program only when it is finished
// (one letter answering a "y/n" does not until a space is typed), a word corrected in place is
// sent a second time after the wrong one, and a word the keyboard takes up again after a
// Backspace is sent from the wrong offset.
//
// Here the field itself is the truth: what it held before an edit against what it holds
// after, as Backspaces and text. Whatever the keyboard did, the line ends up as the field says.
//
// `floor`: the first characters of the field that no longer stand right before the cursor,
// because another key (an arrow, Tab, Ctrl+C) went out after them. An insertion never
// deletes or retypes those; a Backspace is a Backspace wherever it falls.

const DEL = '\x7f';

/** before, after: the field. → { del: characters to delete, text: to type }. */
export function edit(before, after, floor = 0, deleting = false) {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  // Not in the middle of a character of two units (an emoji).
  if (same && /[\ud800-\udbff]/.test(before[same - 1])) same--;
  const keep = deleting ? same : Math.max(same, Math.min(floor, before.length));
  return { del: [...before.slice(keep)].length, text: after.slice(keep) };
}

/** Edits that are not typing: xterm handles a paste by itself. */
const NOT_TYPED = /^(?:insertFrom(?:Paste|Drop|Yank)|history|format)/;

/**
 * type(data): one key or a run of text, for the program. paste(text): text with line breaks in
 * it, which must not run as commands.
 * Feed it the field's events, with the field's value at that moment.
 */
export function createSoftInput({ type, paste }) {
  let before = '';
  let floor = 0;
  return {
    beforeInput({ inputType = '', value }) {
      before = value;
      floor = Math.min(floor, value.length);
      // Nothing left to delete in the field; there may be on the program's line.
      if (!value && inputType.startsWith('delete')) type(DEL);
    },
    input({ inputType = '', value }) {
      const from = before;
      before = value;
      if (NOT_TYPED.test(inputType)) { floor = value.length; return; }
      const { del, text } = edit(from, value, floor, inputType.startsWith('delete'));
      floor = Math.min(floor, value.length);
      for (let i = 0; i < del; i++) type(DEL);
      if (!text) return;
      if (text === '\n') type('\r');
      else if (/[\r\n]/.test(text)) paste(text);
      else type(text);
    },
    /** Something else went to the program: what the field holds is no longer before the cursor. */
    barrier(value) { floor = value.length; },
  };
}

// Keyboards whose composition is not the text yet (pinyin, kana) are left to xterm, which shows
// it over the line and sends what it becomes.
const COMPOSED = /^(?:zh|ja|ko)\b/i;

export const wantsSoftInput = (win) => win.matchMedia('(pointer: coarse)').matches && !COMPOSED.test(win.navigator.language || '');

/**
 * Takes the text input of `term` over from xterm. Keys that are not text (Enter, arrows, a
 * combination with Ctrl) still go through xterm. `mods`: the key bar's Ctrl and Alt.
 */
export function attachSoftInput({ term, win, mods }) {
  const box = term.textarea;
  const doc = win.document;
  const send = (data) => term.input(mods.held() ? mods.apply(data) : data);
  const soft = createSoftInput({ type: send, paste: (text) => term.paste(text) });
  // Before xterm's own listeners, which are on the field.
  const on = (name, fn) => doc.addEventListener(name, (e) => { if (e.target === box) fn(e); }, true);
  const NAMED = { Enter: '\r', Backspace: DEL, Tab: '\t', Escape: '\x1b' };
  const plain = (e) => !e.ctrlKey && !e.altKey && !e.metaKey;
  const isText = (e) => e.keyCode === 229 || e.isComposing || (plain(e) && ([...e.key].length === 1 || e.key === 'Dead' || e.key === 'Unidentified'));

  on('keydown', (e) => {
    if (e.defaultPrevented) return;
    // The browser puts it in the field, and the field is read.
    if (isText(e)) { e.stopPropagation(); return; }
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
    if (e.key === 'Backspace' && plain(e) && box.value && box.selectionEnd > 0) { e.stopPropagation(); return; }
    soft.barrier(box.value);
    if (mods.held() && plain(e) && !e.shiftKey && NAMED[e.key]) {
      e.preventDefault();
      e.stopPropagation();
      send(NAMED[e.key]);
    }
  });
  on('keypress', (e) => { if (plain(e) && e.key !== 'Enter') e.stopPropagation(); });
  on('beforeinput', (e) => { e.stopPropagation(); soft.beforeInput({ inputType: e.inputType, value: box.value }); });
  on('input', (e) => {
    e.stopPropagation();
    const held = mods.held();
    soft.input({ inputType: e.inputType, value: box.value });
    // Ctrl+C typed no "c": the letter stays in the field (taking it out would upset the
    // keyboard's composition) but is not on the line.
    if (held) soft.barrier(box.value);
  });
  for (const name of ['compositionstart', 'compositionupdate', 'compositionend']) on(name, (e) => e.stopPropagation());
  term.gdBarrier = () => soft.barrier(box.value);
}
