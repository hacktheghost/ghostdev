'use strict';
// What every terminal backend shares: session names, the keys that may be sent, the paste
// filter, and the contract itself (docs/adr/0001-desktop-app.md, section 4.1).
// server/test/terminal-contract.js checks a backend against it.
const { HttpError } = require('./http');

const SESS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/;
const SEND_KEYS = new Set(('Enter Escape Tab BTab Space BSpace Up Down Left Right Home End PPage NPage DC ' +
  'C-c C-d C-z C-l C-a C-e C-r C-u C-w C-b').split(' '));

// Control characters other than tab and newline. Inside a paste an escape sequence could end
// the bracket early, and what followed would be typed, newlines and all.
const PASTE_UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

// Sessions ghostdev opens to read a program's own screen (usage-qwen-screen.js). They last seconds
// and are nobody's work: they are not listed.
const PROBE_PREFIX = 'gd-probe-';

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function checkName(s) {
  if (typeof s !== 'string' || !SESS_RE.test(s)) throw new HttpError(400, 'invalid session name', { code: 'session.badName', params: {} });
  return s;
}

// The checks every backend makes on a `send` message ({ s, text, keys, ... }) before acting.
function validateSend({ s, text, keys }) {
  checkName(s);
  if (text != null && (typeof text !== 'string' || text.length > 4096 || text.includes('\0'))) throw new HttpError(400, 'invalid text', { code: 'session.badText', params: {} });
  if (keys != null && (!Array.isArray(keys) || keys.length > 64 || !keys.every((k) => SEND_KEYS.has(k)))) throw new HttpError(400, 'key not allowed', { code: 'session.badKey', params: {} });
}

/**
 * @typedef {object} Pane
 * @property {string} id       opaque pane id, as newSession returned it
 * @property {string} pid      process id of the pane's first process, in digits
 * @property {string} cmd      name of the program in the foreground
 * @property {number} outputAt epoch seconds of the last output
 * @property {string} size     "<columns>x<rows>"
 */

/**
 * @typedef {object} Session
 * @property {string} name
 * @property {number} windows
 * @property {boolean} attached
 * @property {number} created   epoch seconds
 * @property {number} activity  epoch seconds
 * @property {string} cwd       of the active pane
 * @property {string} cmd       of the active pane
 * @property {Pane[]} panes     the active pane first
 */

/**
 * The object createTmux returns, and what a second backend has to be. Semantics as in
 * server/lib/tmux.js.
 *
 * Errors are HttpError: 404 session.notFound, 409 session.exists, 400 session.badName,
 * session.badText and session.badKey, 500 session.tmuxUnavailable.
 *
 * @typedef {object} TerminalBackend
 * @property {"tmux"|"pty"} kind
 * @property {(() => Promise<Session[]>) & { invalidate(): void }} list  cached for one second
 * @property {(name: string) => Promise<boolean>} has
 * @property {(name: string, argv: string[], opts: { cwd: string, env?: Record<string, string> }) => Promise<string>} newSession
 *   starts `argv` (two or more elements) detached and returns its pane id
 * @property {(paneId: string) => Promise<string>} capture  the visible screen as plain text
 * @property {(paneIds: string[]) => Promise<Map<string, string>>} captureMany  missing panes are left out
 * @property {(paneId: string) => Promise<string>} captureStyled  with SGR sequences (typing-guard.js)
 * @property {(paneId: string, text: string) => Promise<boolean>} typeInto
 *   types one line and presses Enter; false when the pane is gone or the user is scrolling it
 * @property {(name: string, lines: number) => Promise<{ name: string, text: string }>} peek
 * @property {(name: string) => Promise<{ ok: true }>} kill
 * @property {(name: string, to: string) => Promise<{ ok: true, name: string }>} rename
 * @property {(m: { s: string, text?: string, keys?: string[], enter?: boolean, paste?: boolean }) => Promise<{ ok: true }>} send
 * @property {(name: string) => Promise<{ ok: true, clients: { cols: number, rows: number }[] }>} [redraw]
 *   tmux only: repaints every attached client and says which size it has
 * @property {() => Promise<Map<string, number[]>>} panePids  session name -> process ids of its panes
 * @property {(name: string, opts: { cwd: string }) => Promise<void>} newShell
 *   the default interactive shell, detached, as attaching to a new name would start it
 * @property {() => Promise<number|null>} [serverStarted]
 *   when the server that holds the sessions started (epoch seconds), null when none runs or
 *   it cannot be told. lib/restore.js tells a reboot from a session that was closed by it.
 * @property {() => Promise<boolean>} [touchScroll]
 *   tmux only: its key bindings scroll a history line by line for the page's touch scrolling
 *   (config/tmux.conf); reported by /stats
 * @property {(req: object, socket: object, head: Buffer, target: { name: string, shell?: string }) => void} [upgrade]
 *   pty only (on Linux ttyd attaches): takes over an authenticated websocket upgrade for a session
 */

module.exports = { SESS_RE, SEND_KEYS, PASTE_UNSAFE, PROBE_PREFIX, stripAnsi, checkName, validateSend };
