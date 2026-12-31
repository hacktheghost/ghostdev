// Whether a terminal's connection still carries anything. A phone that suspended the page, or a
// network that changed, can leave a socket that says it is open and is dead: nothing arrives,
// and its close event may take many minutes. ttyd pings, but a page never sees those, and
// nothing a page can send ttyd is answered: a size that is not new makes tmux draw nothing.
// What is answered without touching the session is the redraw (POST sessions/redraw, tmux
// refresh-client): tmux writes the screen to every client again, so a live socket brings a
// message. It is asked for only when there is a reason to doubt, never on a clock.

// Out of view for longer than this: the connection is checked when it is back.
export const AWAY = 10000;
// Something was typed and nothing at all has arrived since.
export const UNANSWERED = 3000;
// The server has had the screen drawn again: what it takes to arrive on a slow network.
export const ANSWER = 4000;
// The server could not be asked: once more after this, and then the connection counts as lost.
export const AGAIN = 3000;

// ask(): resolves once the server has redrawn, rejects when it could not be asked.
// ready(): the socket is open, and the terminal and the page are in view. dead(): it is.
export function createPulse({ ask, ready, dead, now = Date.now, later = setTimeout, cancel = clearTimeout }) {
  let timer = null, doubt = false, run = 0, since = null;

  function rest() {
    cancel(timer);
    timer = null;
    run++;
  }
  function wait(ms, fn) {
    const due = now() + ms, mine = run;
    cancel(timer);
    timer = later(() => {
      if (mine !== run) return;
      timer = null;
      if (!ready()) { rest(); return; } // look() goes on when it is in view
      // The device slept through the wait: what arrived meanwhile has not been read yet.
      if (now() - due > 2000) check(); else fn();
    }, ms);
  }
  async function check(failed = 0) {
    rest();
    doubt = true;
    if (!ready()) return;
    const mine = run;
    let asked = true;
    try { await ask(); } catch (e) { asked = false; }
    if (mine !== run) return; // something arrived, or it was stopped
    if (!asked && !failed) { wait(AGAIN, () => check(1)); return; }
    if (!asked) { over(); return; }
    wait(ANSWER, over);
  }
  function over() {
    rest();
    doubt = false;
    dead();
  }
  return {
    // A message arrived.
    heard() { if (doubt || timer !== null) { rest(); doubt = false; } },
    // The user typed.
    typed() { if (!doubt && timer === null) wait(UNANSWERED, () => check()); },
    // The network is another one.
    suspect() { check(); },
    away() { since ??= now(); },
    back() {
      const long = since !== null && now() - since > AWAY;
      since = null;
      if (long || doubt) check();
    },
    // This terminal came into view.
    look() { if (doubt) check(); },
    stop() { rest(); doubt = false; },
  };
}
