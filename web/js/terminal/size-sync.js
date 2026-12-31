// Ties a terminal frame to size.js: takes over ttyd's own "fit on every resize event", and once
// a size has settled asks the server for a clean redraw. tmux redraws one client with
// `refresh-client`; the agent inside is not involved and no size is changed for it.
import { post } from '../core/api.js';
import { guardAltBuffer } from './alt-buffer.js';
import { agrees, createFitter, resizeMessage, usable } from './size.js';

export function syncSize({ win, isVisible, getSession, getSocket }) {
  let term = null, check = () => false;

  async function redraw() {
    check();
    const session = getSession();
    let answer;
    try {
      answer = await post('sessions/redraw', { s: session });
    } catch (e) { return; } // a server that is down or older: the terminal itself says what matters
    const socket = getSocket();
    // A size that never reached tmux: said again. tmux redraws by itself when it changes.
    if (term && isVisible() && !agrees(answer?.clients, term) && socket?.readyState === 1) socket.send(resizeMessage(term));
  }

  const fitter = createFitter({
    fit: () => term?.fit?.(),
    ready: () => !!term && isVisible() && usable(win.innerWidth, win.innerHeight),
    settled: redraw,
  });
  // In the capture phase and stopped there: ttyd's listener on the same window never runs.
  win.addEventListener('resize', (e) => {
    if (!term) return; // still starting: ttyd fits it
    e.stopImmediatePropagation();
    fitter.request();
  }, true);
  // Back to this browser tab: as good a moment as any to make sure.
  win.document.addEventListener('visibilitychange', () => { if (!win.document.hidden && isVisible()) fitter.shown(); });

  return {
    attach(next) {
      term = next;
      check = guardAltBuffer(term);
      fitter.request();
    },
    request: fitter.request,
    shown: fitter.shown,
    stop: fitter.stop,
  };
}
