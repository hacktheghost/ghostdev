// GET /agents/setup-state as it changes: the installations in progress and ghostdev's own Node.
// Pushed by the server; asked for while there is no event stream and something is going on.
import { get } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { subscribe } from '../core/live.js';
import { addStrings, has, t } from '../i18n/index.js';
import { failTexts } from '../ui/toast.js';
import strings from './setup-i18n.js';
import { downloading } from './setup-model.js';

addStrings(strings);
failTexts.push((e) => {
  const key = e?.code ? 'as_e_' + String(e.code).replace(/\./g, '_') : '';
  return key && has(key) ? t(key, e.params || {}) : null;
});

const bus = createEmitter();
let state = null;
let timer = null;

export const setupState = () => state;
export const onSetup = (fn) => bus.on('state', fn);
export function setState(next) {
  if (!next?.runtime) return;
  state = next;
  bus.emit('state', state);
}
const busy = () => !!state && (downloading(state.runtime) || state.runs.some((r) => r.state === 'open' || r.state === 'checking'));

export async function watchSetup() {
  clearTimeout(timer);
  try { setState(await get('agents/setup-state', null, { timeout: 15000 })); } catch (e) { /* the next one */ }
  clearTimeout(timer);
  if (busy()) timer = setTimeout(watchSetup, document.documentElement.dataset.live === 'events' ? 15000 : 2000);
}
subscribe('agent-setup', setState);
