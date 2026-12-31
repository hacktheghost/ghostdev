import { h } from '../core/dom.js';

// Replaces `target` with a text field until Enter or blur (commit) or Escape (cancel).
export function inlineInput(target, value, label, onDone) {
  const input = h('input', { type: 'text', class: 'inline', value, 'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  let done = false;
  const finish = (commit, refocus) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    input.replaceWith(target);
    // Keyboard commits return to the control; a blur leaves focus where the user went.
    if (refocus) target.focus?.({ preventScroll: true });
    onDone(commit && next && next !== value ? next : null);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true, true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
  });
  for (const type of ['click', 'dblclick', 'pointerdown', 'contextmenu', 'auxclick']) input.addEventListener(type, (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true, false));
  target.replaceWith(input);
  input.focus();
  input.select();
  return input;
}
export const inlineActive = () => !!document.querySelector('input.inline');
