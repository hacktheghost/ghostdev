// A plain text editor with line numbers, a mark on the lines the server complains about and the
// complaint beside them. Lines do not wrap, so numbers and marks stay aligned.
import { h } from '../core/dom.js';
import { isMod } from '../core/platform.js';
import { problemText } from './text.js';

const LINE = 19; // as in harness.css
const PAD = 8;

export function createEditor({ value, readOnly, label, onInput, onSave }) {
  const area = h('textarea', { class: 'hn-ed-text', wrap: 'off', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': label });
  area.value = value;
  area.readOnly = !!readOnly;
  const numbers = h('pre', { class: 'hn-ed-nums' });
  const dots = h('div', { class: 'hn-ed-dots' });
  const notes = h('div', { class: 'hn-ed-notes', 'aria-hidden': 'true' });
  const el = h('div', { class: 'hn-ed' },
    h('div', { class: 'hn-ed-gutter', 'aria-hidden': 'true' }, numbers, dots),
    h('div', { class: 'hn-ed-main' }, area, notes));
  let problems = [];
  let saved = [];
  let count = 0;

  const sync = () => {
    const shift = `translateY(${-area.scrollTop}px)`;
    for (const layer of [numbers, dots, notes]) layer.style.transform = shift;
  };
  function paint() {
    const lines = area.value.split('\n');
    if (lines.length !== count) {
      count = lines.length;
      numbers.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
    }
    // A complaint belongs to the line as it was saved: an edited line drops it.
    const byLine = new Map();
    for (const p of problems) {
      if (!p.line || lines[p.line - 1] !== saved[p.line - 1]) continue;
      byLine.set(p.line, [...(byLine.get(p.line) || []), p]);
    }
    dots.replaceChildren();
    notes.replaceChildren();
    for (const [line, list] of byLine) {
      const level = list.some((p) => p.severity === 'error') ? 'error' : list[0].severity;
      const text = list.map(problemText).join(' ');
      const dot = h('div', { class: 'hn-ed-dot is-' + level, title: text });
      const note = h('div', { class: 'hn-ed-note is-' + level, text });
      dot.style.top = note.style.top = `${PAD + (line - 1) * LINE}px`;
      dots.append(dot);
      notes.append(note);
    }
    sync();
  }

  area.addEventListener('scroll', sync, { passive: true });
  area.addEventListener('input', () => { paint(); onInput(area.value); });
  area.addEventListener('keydown', (e) => {
    if (isMod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); onSave(); }
  });

  return {
    el,
    get value() { return area.value; },
    set value(next) {
      if (area.value === next) return;
      const { scrollTop, selectionStart } = area;
      area.value = next;
      area.setSelectionRange(Math.min(selectionStart, next.length), Math.min(selectionStart, next.length));
      area.scrollTop = scrollTop;
      paint();
    },
    setProblems(list, savedText) {
      problems = list || [];
      saved = String(savedText).split('\n');
      paint();
    },
    setReadOnly(on) { area.readOnly = !!on; },
    goTo(line, column) {
      const lines = area.value.split('\n');
      const at = Math.min(line, lines.length) - 1;
      const start = lines.slice(0, at).reduce((n, l) => n + l.length + 1, 0);
      area.focus({ preventScroll: true });
      if (column) area.setSelectionRange(start + column - 1, start + column - 1);
      else area.setSelectionRange(start, start + lines[at].length);
      area.scrollTop = Math.max(0, at * LINE - area.clientHeight / 3);
      area.scrollLeft = 0;
      sync();
    },
    focus: () => area.focus({ preventScroll: true }),
  };
}
