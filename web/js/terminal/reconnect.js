// When a terminal loses its connection. ttyd 1.7.7 reconnects by itself only while its socket
// never reported an error; after one (a phone that suspended the page, a network that changed,
// a server that restarted) it waits for the Enter key, which on a phone means opening the
// keyboard. Here the terminal comes back without being asked: as soon as the page is in view,
// the server answers and still has the session. Nothing is retried while the page is hidden.

// Before the first try, then between tries that found no server.
export const WAITS = [0, 1000, 2000, 4000, 8000, 15000];
// A connection that lasted this long was a good one: the next loss starts from the first wait.
export const STABLE = 5000;
// What reconnects is given this long to open a connection before the frame is loaded again.
export const GIVE_UP = 10000;
// A notice only for a loss that lasts: most are over before it could be read.
export const QUIET = 700;

// probe(asked): 'here' (the server has the session), 'gone' (it answers, without it) or
// 'unreachable'; `asked` when the user pressed the button. say(state): 'ok' | 'reconnecting' | 'offline' | 'ended'. reload(): the frame
// again, from nothing.
export function createLink({ probe, hidden, say, reload, later = setTimeout, cancel = clearTimeout }) {
  let pending = null, attempt = 0, timer = null, stable = null, watchdog = null, quiet = null, trying = false, shown = 'ok';

  function tell(state) {
    cancel(quiet);
    quiet = null;
    if (state === shown) return;
    if (state === 'reconnecting' && shown === 'ok') {
      quiet = later(() => { quiet = null; shown = state; say(state); }, QUIET);
      return;
    }
    shown = state;
    say(state);
  }

  function schedule() {
    cancel(timer);
    timer = later(attemptNow, WAITS[Math.min(attempt, WAITS.length - 1)]);
    attempt++;
  }

  async function attemptNow(force = false) {
    cancel(timer);
    timer = null;
    if (!pending || trying) return;
    if (hidden() && !force) return; // wake() comes when it is in view again
    trying = true;
    let found;
    try { found = await probe(force); } catch (e) { found = 'unreachable'; }
    trying = false;
    if (!pending) return;
    if (found === 'unreachable') { tell('offline'); schedule(); return; }
    if (found === 'gone' && !force) { tell('ended'); return; }
    tell('reconnecting');
    const go = pending;
    pending = null;
    cancel(watchdog);
    watchdog = later(() => { watchdog = null; lost(reload); }, GIVE_UP);
    try { go(); } catch (e) { cancel(watchdog); watchdog = null; lost(reload); }
  }

  // The connection is gone; `reconnect` makes a new one when called.
  function lost(reconnect) {
    cancel(stable);
    cancel(watchdog);
    stable = watchdog = null;
    pending = reconnect;
    tell('reconnecting');
    schedule();
  }

  return {
    lost,
    opened() {
      cancel(timer);
      cancel(watchdog);
      cancel(stable);
      timer = watchdog = null;
      pending = null;
      // One that closes again soon is retried a little later, never much later.
      attempt = Math.min(attempt, 2);
      stable = later(() => { stable = null; attempt = 0; }, STABLE);
      tell('ok');
    },
    // The page is in view again, the network is back, or the server answered something else.
    wake() { if (pending && !trying) { attempt = Math.min(attempt, 1); attemptNow(); } },
    // The user asked: also for a session the server no longer lists.
    retry() { if (pending) { attempt = 0; attemptNow(true); } },
    stop() {
      for (const t of [timer, stable, watchdog, quiet]) cancel(t);
      timer = stable = watchdog = quiet = null;
      pending = null;
    },
    get waiting() { return !!pending; },
  };
}
