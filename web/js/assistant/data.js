// What the server says about Ghost (GET /assistant, the `assistant` event) and the requests
// that change it. Browser-only preferences (voice) live in core/settings.js.
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { createEmitter } from '../core/emitter.js';
import * as store from '../core/store.js';

const events = createEmitter();
const EMPTY = { enabled: true, opened: false, state: 'unopened', agent: null, agentUsed: null, workspaceId: null, session: null, restartNeeded: false, error: null, confirmations: [] };

export const ghost = { status: EMPTY, loaded: false, supported: true };
export const onGhost = (fn) => events.on('change', fn);

function take(status) {
  if (!status || typeof status !== 'object') return;
  ghost.status = Object.assign({}, EMPTY, status);
  ghost.loaded = true;
  events.emit('change');
}

export async function load() {
  try {
    take(await get('assistant', null, { timeout: 8000 }));
  } catch (e) {
    // An older server has no assistant: nothing is shown.
    if (e.status === 404) { ghost.supported = false; ghost.loaded = true; events.emit('change'); }
  }
}

const call = async (path, body) => { const status = await post(path, body, { timeout: 60000 }); take(status); return status; };
export const open = () => call('assistant/open', {});
export const restart = (fresh = false) => call('assistant/restart', { fresh });
export const stop = () => call('assistant/stop', {});
export const configure = (patch) => call('assistant/settings', patch);
/** The user's answer to something Ghost asked to be allowed to do. */
export async function decide(id, approve) {
  const result = await post('assistant/confirm', { id, approve }, { timeout: 30000 });
  await load();
  return result;
}

export function start() {
  subscribe('assistant', take);
  store.on('online', () => { if (store.data.online) load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  return load();
}
