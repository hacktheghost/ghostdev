// The keys the on-screen bar can hold, and the arrangements offered in settings. No DOM.
// data: the bytes typed; api: the same through /sessions/send, for a terminal whose frame is
// not reachable yet; name: a string key, or a name that needs no translation.

const ctrl = (letter) => ({ label: '^' + letter, name: 'Ctrl ' + letter, data: String.fromCharCode(letter.charCodeAt(0) & 31), api: { keys: ['C-' + letter.toLowerCase()] } });
const char = (ch) => ({ label: ch, name: ch, data: ch, api: { text: ch } });
// Held down, these repeat like a key of a keyboard.
const arrow = (label, name, final) => ({ label, name, cursorKey: final, repeat: true, api: { keys: [name] } });
const page = (label, name, data, key) => ({ label, name, data, repeat: true, api: { keys: [key] } });

export const KEYS = {
  esc: { label: 'Esc', name: 'Escape', data: '\x1b', api: { keys: ['Escape'] } },
  tab: { label: 'Tab', name: 'Tab', data: '\t', api: { keys: ['Tab'] } },
  btab: { label: '⇧Tab', name: 'Shift Tab', data: '\x1b[Z', api: { keys: ['BTab'] } },
  ctrl: { label: 'Ctrl', name: 'Ctrl', modifier: 'ctrl' },
  alt: { label: 'Alt', name: 'Alt', modifier: 'alt' },
  enter: { label: '⏎', name: 'Enter', data: '\r', api: { keys: ['Enter'] } },
  up: arrow('↑', 'Up', 'A'), down: arrow('↓', 'Down', 'B'), left: arrow('←', 'Left', 'D'), right: arrow('→', 'Right', 'C'),
  mic: { i18n: 'dict_button', mic: true },
  keyboard: { i18n: 'keyboardToggle', icon: 'keyboard', keyboard: true },
  attach: { i18n: 'drop_attach', icon: 'paperclip', attach: true },
  paste: { i18n: 'paste', icon: 'paste', paste: true },
  'ctrl-c': ctrl('C'), 'ctrl-d': ctrl('D'), 'ctrl-z': ctrl('Z'), 'ctrl-r': ctrl('R'), 'ctrl-l': ctrl('L'),
  'ctrl-a': ctrl('A'), 'ctrl-e': ctrl('E'), 'ctrl-u': ctrl('U'), 'ctrl-w': ctrl('W'), 'ctrl-b': ctrl('B'),
  home: { ...page('Home', 'Home', '\x1b[H', 'Home'), repeat: false }, end: { ...page('End', 'End', '\x1b[F', 'End'), repeat: false },
  pgup: page('PgUp', 'Page Up', '\x1b[5~', 'PPage'), pgdn: page('PgDn', 'Page Down', '\x1b[6~', 'NPage'),
  del: page('Del', 'Delete', '\x1b[3~', 'DC'), bksp: page('⌫', 'Backspace', '\x7f', 'BSpace'),
  slash: char('/'), minus: char('-'), pipe: char('|'), colon: char(':'), tilde: char('~'), backslash: char('\\'),
  dollar: char('$'), percent: char('%'), star: char('*'), amp: char('&'), equals: char('='), underscore: char('_'),
  quote: char('"'), apostrophe: char("'"), backtick: char('`'), bracket: char('['), brace: char('{'), less: char('<'), greater: char('>'),
  hash: char('#'), at: char('@'), bang: char('!'), question: char('?'),
};

// Two rows of eight on a phone held upright. The first is what an agent's prompt asks for most.
export const PRESETS = {
  default: ['esc', 'tab', 'btab', 'ctrl', 'alt', 'ctrl-c', 'up', 'enter', 'mic', 'keyboard', 'paste', 'attach', 'slash', 'left', 'down', 'right'],
  vim: ['esc', 'colon', 'slash', 'ctrl', 'ctrl-r', 'tab', 'up', 'enter', 'keyboard', 'paste', 'dollar', 'percent', 'star', 'left', 'down', 'right'],
  tmux: ['ctrl-b', 'esc', 'ctrl', 'alt', 'tab', 'ctrl-c', 'up', 'enter', 'keyboard', 'paste', 'bracket', 'quote', 'percent', 'left', 'down', 'right'],
};
export const MOST_KEYS = 24;

const CLUSTER = ['up', 'enter', 'left', 'down', 'right'];
/** Whether the arrows and Enter are all there, and are set as on a keyboard, up over down. */
export const clustered = (ids) => CLUSTER.every((id) => ids.includes(id));

/** A stored choice as a list that can be shown: known keys, once each, not too many; else the default. */
export function keysFrom(stored) {
  if (!Array.isArray(stored)) return PRESETS.default.slice();
  const ids = [...new Set(stored)].filter((id) => Object.hasOwn(KEYS, id)).slice(0, MOST_KEYS);
  return ids.length ? ids : PRESETS.default.slice();
}

/** The preset a list is, or 'custom'. */
export const presetOf = (ids) => Object.keys(PRESETS).find((name) => PRESETS[name].join() === ids.join()) || 'custom';

export function moveKey(ids, id, by) {
  const from = ids.indexOf(id), to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return ids;
  const next = ids.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
