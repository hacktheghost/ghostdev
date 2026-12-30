// Tells the server which terminals are being looked at, so it does not announce what is
// already on screen. "Looking at": shown in the active workbench while the page is visible
// and focused. One id per tab; the server forgets a report after 45 s.
import { apiUrl, post } from '../core/api.js';
import { lookedAt } from '../core/status.js';
import { isOwner } from '../core/role.js';
import * as wb from '../workbench/index.js';
import { machineOf, watching } from '../machines/index.js';

const BEAT_MS = 20000;
const CLIENT = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');

export const onScreen = () => lookedAt(wb.visibleSessions(), { hidden: document.hidden, focused: document.hasFocus() });

let sent = '[]';
let sentAt = 0;
let busy = false;
let unsupported = false; // or not for this person: the notifications are the owner's
let seen = '[]';
let changed = () => {};

async function report(names) {
  busy = true;
  const key = JSON.stringify(names);
  try {
    watching(CLIENT, names);
    await post('sessions/watching', { client: CLIENT, sessions: names.filter((n) => !machineOf(n)) }, { timeout: 8000 });
    sent = key;
    sentAt = Date.now();
  } catch (e) {
    if (e.status === 404) unsupported = true;
    else sent = null; // try again on the next tick
  }
  busy = false;
  if (!unsupported && sent !== null && JSON.stringify(onScreen()) !== sent) sync();
}

function sync() {
  const names = onScreen();
  const key = JSON.stringify(names);
  if (key !== seen) { seen = key; changed(); }
  if (busy || unsupported) return;
  if (key !== sent || (names.length && Date.now() - sentAt >= BEAT_MS)) report(names);
}

// A closing tab must not keep a session silent for another 45 s.
function leave() {
  if (unsupported || sent === '[]') return;
  sent = '[]';
  fetch(apiUrl('sessions/watching'), { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Ghostdev': '1' }, body: JSON.stringify({ client: CLIENT, sessions: [] }) }).catch(() => {});
}

/** `onChange` runs whenever what is on screen changes. */
export function init(onChange) {
  changed = onChange;
  unsupported = !isOwner();
  const soon = () => setTimeout(sync, 0); // after the focus has moved
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('focus', soon);
  window.addEventListener('blur', soon);
  window.addEventListener('pagehide', leave);
  window.addEventListener('pageshow', soon);
  for (const event of ['rendered', 'select', 'focus']) wb.onWorkbench(event, soon);
  // Focus moving from a terminal's frame to another window fires nothing here.
  setInterval(sync, 1000);
  sync();
}
