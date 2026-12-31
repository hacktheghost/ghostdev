'use strict';
/*
 * The picture of a workspace's browser for the panels that show it: an event stream per panel
 * with JPEG frames (the DevTools screencast) and the state around them. The panel says which
 * frame it has drawn; how long that takes decides the quality and the pace, and a panel that
 * does not keep up skips frames instead of queueing them. No panel, no screencast.
 */
const crypto = require('crypto');

const LEVELS = [{ quality: 72, pace: 45 }, { quality: 55, pace: 90 }, { quality: 40, pace: 180 }, { quality: 28, pace: 400 }];
const SLOW_MS = 500, FAST_MS = 160;   // from sending a frame to hearing it was drawn
const LEVEL_MS = 2500;                // between two changes of level
const IN_FLIGHT = 2;
const MAX_BUFFER = 6 * 1024 * 1024;
const BEAT_MS = 15 * 1000;

const frameOf = (type, payload) => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;

// size(): the session's viewport. A slot (../browser.js) has one of these for its whole life.
function createLive({ now = Date.now } = {}) {
  const viewers = new Map(); // id -> { id, res, width, sent: Map(seq -> time), behind }
  let session = null, cast = null, seq = 0, latest = null, level = 0, levelAt = 0, hold = null, lastFrameAt = 0;

  const quiet = (promise) => promise.catch(() => {});
  function write(viewer, text) {
    const { res } = viewer;
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > MAX_BUFFER) { res.destroy(); return; }
    res.write(text);
  }
  const beat = setInterval(() => { for (const v of viewers.values()) write(v, ': ping\n\n'); }, BEAT_MS);
  if (beat.unref) beat.unref();

  function stopCast() {
    if (!cast) return;
    const old = cast;
    cast = null;
    clearTimeout(hold);
    hold = null;
    if (session && !session.stopped()) quiet(session.send('Page.stopScreencast', {}, old.sessionId));
  }

  // Starts, moves or stops the screencast so that it shows the tab in front to whoever looks.
  function sync({ restart = false } = {}) {
    const tab = session && !session.stopped() && viewers.size ? session.active() : null;
    if (!tab) { stopCast(); return; }
    const width = Math.max(...[...viewers.values()].map((v) => v.width));
    if (cast && cast.sessionId === tab.sessionId && cast.width === width && !restart) return;
    stopCast();
    cast = { sessionId: tab.sessionId, width };
    quiet(session.send('Page.startScreencast', { format: 'jpeg', quality: LEVELS[level].quality, maxWidth: width, maxHeight: width * 2, everyNthFrame: 1 }, tab.sessionId));
  }

  function offer(viewer) {
    if (!latest || viewer.sent.size >= IN_FLIGHT) { viewer.behind = !!latest; return; }
    viewer.behind = false;
    viewer.sent.set(latest.seq, now());
    write(viewer, latest.text);
  }

  // The browser sends the next frame when this one is acknowledged: that sets the pace.
  function release() {
    if (!cast || !cast.owed || hold) return;
    if (![...viewers.values()].some((v) => v.sent.size < IN_FLIGHT)) return;
    const wait = Math.max(0, lastFrameAt + LEVELS[level].pace - now());
    hold = setTimeout(() => {
      hold = null;
      if (!cast || !cast.owed) return;
      const owed = cast.owed;
      cast.owed = 0;
      quiet(session.send('Page.screencastFrameAck', { sessionId: owed }, cast.sessionId));
    }, wait);
  }

  return {
    viewers,
    attach(next) { stopCast(); session = next; latest = null; sync(); },
    sync,
    frame(tab, { data, metadata, sessionId }) {
      if (!cast || cast.sessionId !== tab.sessionId) { if (session) quiet(session.send('Page.screencastFrameAck', { sessionId }, tab.sessionId)); return; }
      cast.owed = sessionId;
      lastFrameAt = now();
      seq++;
      latest = { seq, text: frameOf('frame', { seq, tab: tab.id, width: metadata.deviceWidth, height: metadata.deviceHeight, data }) };
      for (const viewer of viewers.values()) offer(viewer);
      release();
    },
    drawn(viewer, upTo) {
      let took = 0;
      for (const [n, at] of viewer.sent) if (n <= upTo) { took = Math.max(took, now() - at); viewer.sent.delete(n); }
      if (took) {
        viewer.pace = viewer.pace ? viewer.pace * 0.7 + took * 0.3 : took;
        const worst = Math.max(...[...viewers.values()].map((v) => v.pace || 0));
        const next = worst > SLOW_MS ? Math.min(LEVELS.length - 1, level + 1) : worst < FAST_MS ? Math.max(0, level - 1) : level;
        if (next !== level && now() - levelAt > LEVEL_MS) { level = next; levelAt = now(); sync({ restart: true }); }
      }
      if (viewer.behind) offer(viewer);
      release();
    },
    // -> the viewer; its id is what lets a panel send input later.
    add(req, res, { width, state, gone }) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
      req.socket.setNoDelay(true);
      const viewer = { id: crypto.randomBytes(12).toString('hex'), res, width, sent: new Map(), behind: false, pace: 0 };
      viewers.set(viewer.id, viewer);
      res.on('close', () => { viewers.delete(viewer.id); sync(); release(); gone(viewer); });
      write(viewer, `retry: 2000\n\n${frameOf('hello', { viewer: viewer.id })}${frameOf('state', state)}`);
      sync();
      if (latest) offer(viewer);
      return viewer;
    },
    tell(type, payload) { const text = frameOf(type, payload); for (const viewer of viewers.values()) write(viewer, text); },
    level: () => level,
    close() { clearInterval(beat); stopCast(); for (const viewer of [...viewers.values()]) viewer.res.end(); }
  };
}

module.exports = { createLive, LEVELS };
