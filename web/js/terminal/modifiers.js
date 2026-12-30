// Ctrl and Alt of the on-screen key bar: one tap holds a modifier for the next key, a second
// tap right after it locks it, one more lets go. And what a held modifier makes of a key's
// bytes, wherever the key came from (the bar, the phone's keyboard). No DOM.

/** Two taps this close (ms) are a double tap. */
export const DOUBLE_TAP_MS = 400;

const ESC = '\x1b';

/** The control character of one character, or null: Ctrl+C → \x03, Ctrl+Space → NUL. */
export function controlCode(ch) {
  if (/^[a-z@[\\\]^_]$/i.test(ch)) return String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 31);
  return ch === ' ' ? '\0' : ch === '?' ? '\x7f' : null;
}

/** The bytes of a key with modifiers held, as xterm encodes them. Text of more than one character is left as it is. */
export function encode(data, { ctrl = false, alt = false }) {
  if (!ctrl && !alt) return data;
  const cursor = /^\x1b[[O]([ABCDHF])$/.exec(data);
  if (cursor) return `${ESC}[1;${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}${cursor[1]}`;
  const page = /^\x1b\[([2356])~$/.exec(data);
  if (page) return `${ESC}[${page[1]};${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}~`;
  if ([...data].length !== 1) return data;
  let out = data;
  if (ctrl) out = data === '\x7f' ? '\b' : controlCode(data) ?? data;
  return alt ? ESC + out : out;
}

/** onChange(name, state): 'off', 'once' or 'locked'. */
export function createModifiers({ now, onChange = () => {} }) {
  const state = { ctrl: 'off', alt: 'off' };
  const tapped = { ctrl: -Infinity, alt: -Infinity };
  const set = (name, value) => { if (state[name] !== value) { state[name] = value; onChange(name, value); } };
  return {
    tap(name) {
      const t = now();
      const again = t - tapped[name] < DOUBLE_TAP_MS;
      tapped[name] = t;
      set(name, state[name] === 'off' ? 'once' : state[name] === 'once' && again ? 'locked' : 'off');
    },
    held: () => state.ctrl !== 'off' || state.alt !== 'off',
    state: (name) => state[name],
    /** What to send for a key; a modifier held for one key lets go. */
    apply(data) {
      const out = encode(data, { ctrl: state.ctrl !== 'off', alt: state.alt !== 'off' });
      this.used();
      return out;
    },
    used() { for (const name of ['ctrl', 'alt']) if (state[name] === 'once') set(name, 'off'); },
    release() { for (const name of ['ctrl', 'alt']) set(name, 'off'); },
  };
}
