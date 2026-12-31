// Which plain sessions may have a tab here. Attaching to one that does not exist makes it, so a
// tab left over from before would bring back what the user ended: only a name that was asked for
// in this page is made; any other tab goes once its session is known to be gone.
import * as store from '../core/store.js';
import { machineOf } from '../machines/ids.js';

const WAIT = 15000;

export function createLoose({ now = Date.now } = {}) {
  const asked = new Set(); // to be made by attaching
  const coming = new Map(); // name -> since when: the server makes it, or it is being renamed
  const known = (name) => store.sessionsKnown(name) && (!!machineOf(name) || store.lostKnown());
  const expected = (name) => {
    if (now() - (coming.get(name) ?? -Infinity) < WAIT) return true;
    coming.delete(name);
    return false;
  };
  return {
    WAIT,
    /** The user wants a new session with this name. */
    ask: (name) => { asked.add(name); },
    /** A session with this name is on its way, or about to be called something else. */
    expect: (name) => { coming.set(name, now()); },
    renamed: (from, to) => { if (asked.delete(from)) asked.add(to); else coming.set(to, now()); coming.delete(from); },
    forget: (name) => { asked.delete(name); coming.delete(name); },
    mayAttach: (name) => !!store.session(name) || asked.has(name),
    /** Whether a session is over as far as anybody knows: not running, not to be started again, not asked for. */
    over: (name) => known(name) && !store.session(name) && !store.keepsPlace(name) && !asked.has(name) && !expected(name),
    /** The tabs of a layout whose session is over. A session that is listed was made: it is not asked for any more. */
    stale(tabs) {
      const out = [];
      for (const tab of tabs) {
        if (tab.kind !== 'terminal') continue;
        if (store.session(tab.session) && !store.isPending(tab.session)) { asked.delete(tab.session); coming.delete(tab.session); } else if (this.over(tab.session)) out.push(tab.id);
      }
      return out;
    },
  };
}
