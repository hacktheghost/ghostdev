// The content layer: one element per tab (terminal iframe or panel view) in a flat
// container, positioned over the slot of the pane that shows it. Iframes are never moved
// in the DOM, because moving one reloads it; splitting and dragging only move rectangles.
import { h } from '../core/dom.js';
import { settings } from '../core/settings.js';
import { glassState, onBackground } from '../core/background.js';
import { onTheme, terminalColours } from '../core/theme.js';
import { openExternal } from '../core/external.js';
import { patchTerm } from './patches.js';
import { syncSize } from './size-sync.js';
import { watchTerminal } from '../drop/index.js';
import { machineOf } from '../machines/ids.js';
import { isOwner } from '../core/role.js';
import { get, request } from '../core/api.js';
import { t } from '../i18n/index.js';
import { createLink } from './reconnect.js';
import { createPulse } from './pulse.js';

export const MAX_LIVE_TERMINALS = 12;

// The keyboard is in a field: something that loads or reconnects must not take it away.
export const typing = (el) => !!el?.matches?.('input:not([type="checkbox"], [type="radio"], [type="button"]), textarea, select, [contenteditable=""], [contenteditable="true"]');

// disableResizeOverlay: xterm's "143x51" readout would flash in every pane on each refit.
// A terminal of another machine is this app's own page (web/term), attached through this server;
// so are all of them for who is not the owner: ttyd is not theirs to reach (docs/sharing.md).
const frameUrl = (session) => (!isOwner() ? 'term/?shared=1&arg=' : machineOf(session) ? 'term/?machine=' + machineOf(session) + '&arg=' : 'tty/?arg=') + encodeURIComponent(session) + '&disableResizeOverlay=true' + (settings.fontSize ? '&fontSize=' + settings.fontSize : '');

// Something can stand in front of a terminal (the chat view of its session): it then takes
// the focus meant for that terminal. `cover(tabId, focus)` says whether it does.
let cover = null;
export const setCover = (fn) => { cover = fn; };
export const covered = (tabId) => !!cover?.(tabId, false);

export function createContentLayer(root, hooks) {
  const items = new Map();
  let clock = 0;
  for (const on of [onBackground, onTheme]) on(() => { for (const item of items.values()) if (item.kind === 'terminal') glass(item); });
  // Back in view or back on the network: terminals that lost their connection try at once.
  // One that did not hear of a loss may have lost it all the same: pulse.js finds out.
  const each = (fn) => { for (const item of items.values()) if (item.kind === 'terminal') fn(item); };
  const wake = () => each((item) => { item.link.wake(); item.pulse.back(); });
  const away = () => each((item) => item.pulse.away());
  const otherNetwork = () => each((item) => { item.link.wake(); item.pulse.suspect(); });
  document.addEventListener('visibilitychange', () => (document.hidden ? away() : wake()));
  window.addEventListener('pagehide', away);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', otherNetwork);
  navigator.connection?.addEventListener?.('change', otherNetwork);

  // Whether the server still has the terminal's session. A loose session that never attached
  // is not listed yet: attaching is what creates it.
  async function probe(item, asked) {
    let list;
    try { list = await get('sessions', { fresh: 1 }, { timeout: 8000 }); } catch (e) { return 'unreachable'; }
    const name = item.getSession();
    const names = (Array.isArray(list) ? list : list?.sessions || []).map((s) => s.name);
    if (names.includes(name) || (!item.attached && !name.startsWith('gw-'))) return 'here';
    // It may have been lost rather than ended: then its tab offers to start it again, and this
    // terminal is taken away.
    if (!asked) await hooks.gone();
    return 'gone';
  }

  // Open by its own account, and carrying nothing. Its close event would come much later, so it
  // is not waited for; a closed socket hands over no more messages either.
  function drop(item) {
    const socket = item.socket;
    if (!socket?.ttyd || items.get(item.tabId) !== item) return;
    item.socket = null;
    try { socket.close(); } catch (e) { /* closed */ }
    item.link.lost(() => (socket.again ? socket.again() : reload(item)));
  }

  // The frame again, from nothing. The element is replaced rather than given a new src, which
  // would add a history entry.
  function reload(item) {
    if (items.get(item.tabId) !== item) return;
    const fresh = item.el.cloneNode();
    fresh.src = frameUrl(item.getSession());
    fresh.addEventListener('load', () => hookFrame(item));
    item.el.replaceWith(fresh);
    item.el = fresh;
    item.look = item.base = item.painted = undefined;
    item.socket = null;
    item.pulse.stop();
  }

  // What the terminal says about its connection, with a button a finger can reach: drawn in
  // the frame itself, over the screen it speaks of.
  function notice(item, state) {
    item.el.dataset.link = state;
    let doc;
    try { doc = item.el.contentDocument; } catch (e) { return; }
    if (!doc?.body) return;
    doc.getElementById('gd-link')?.remove();
    if (state === 'ok') return;
    const box = doc.createElement('div');
    box.id = 'gd-link';
    box.setAttribute('role', 'status');
    box.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:20;display:flex;align-items:center;gap:10px;max-width:calc(100% - 24px);padding:8px 12px;border-radius:10px;background:rgba(22,25,34,.94);color:#E6E9F0;font:13px/1.35 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.45)';
    const text = doc.createElement('span');
    text.textContent = t(state === 'offline' ? 'linkOffline' : state === 'ended' ? 'linkEnded' : 'linkReconnecting');
    box.append(text);
    if (state !== 'reconnecting') {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = t(state === 'ended' ? 'linkStart' : 'retry');
      button.style.cssText = 'flex:none;min-height:36px;padding:0 14px;border:0;border-radius:8px;background:#F4E3A1;color:#16130a;font:600 13px system-ui,sans-serif;cursor:pointer';
      button.addEventListener('click', () => item.link.retry());
      box.append(button);
    }
    doc.body.append(box);
  }

  // A see-through terminal draws no background of its own: the element behind it carries the
  // tint (.content), and xterm renders its text for a clear canvas. A theme's colours go over
  // those the server sent (item.base). Changes apply live.
  function glass(item) {
    let term, doc;
    try {
      term = item.el.contentWindow.term;
      doc = item.el.contentDocument;
    } catch (e) { return; }
    if (!term?.options || !doc?.body) return;
    const on = glassState().seeThrough;
    const own = terminalColours();
    const look = JSON.stringify([on, own]);
    if (look === item.look) return;
    const now = term.options.theme || {};
    // Fresh colours of the server's, unless these are still the ones put here.
    if (item.look === undefined && JSON.stringify(now) !== item.painted) item.base = undefined;
    if (!item.base) {
      if (!on && !own) return; // as the server wants it
      item.base = now;
    }
    item.look = look;
    const theme = { ...item.base, ...own };
    const solid = theme.background;
    if (on) Object.assign(theme, { background: own?.background ? own.background + '00' : 'rgba(15, 17, 23, 0)', cursorAccent: theme.cursorAccent || solid });
    term.options.allowTransparency = on;
    term.options.theme = theme;
    item.painted = JSON.stringify(theme);
    for (const el of [doc.documentElement, doc.body]) el.style.background = on ? 'transparent' : own?.background || '';
    // Without the app's colour scheme Chrome backs a clear frame with white.
    doc.documentElement.style.colorScheme = on ? 'dark' : '';
  }

  function terminal(tabId, { getSession, title }) {
    let item = items.get(tabId);
    if (item) return item;
    const frame = h('iframe', { class: 'content terminal', title, src: frameUrl(getSession()), allow: 'clipboard-read; clipboard-write', id: 'content-' + tabId });
    item = { tabId, kind: 'terminal', el: frame, getSession, shownAt: ++clock, visible: false, rect: '' };
    item.link = createLink({ probe: (asked) => probe(item, asked), hidden: () => document.hidden, say: (state) => notice(item, state), reload: () => reload(item) });
    item.pulse = createPulse({
      ask: () => request('sessions/redraw', { method: 'POST', body: { s: item.getSession() }, timeout: 5000 }),
      ready: () => item.visible && !document.hidden && !!item.socket?.ttyd && item.socket.readyState === 1,
      dead: () => drop(item),
    });
    frame.addEventListener('load', () => hookFrame(item));
    items.set(tabId, item);
    root.append(frame);
    return item;
  }

  function hookFrame(item) {
    let win;
    try {
      win = item.el.contentWindow;
      win.document.addEventListener('keydown', hooks.key, true);
    } catch (e) {
      // Not same origin: the browser's own page for a server it could not reach.
      item.link.lost(() => reload(item));
      return;
    }
    win.document.addEventListener('keydown', hooks.stickyKey, true);
    win.document.addEventListener('beforeinput', hooks.stickyInput, true);
    win.document.addEventListener('pointerdown', () => hooks.pointerDown(item.tabId), true);
    item.size?.stop();
    item.size = syncSize({ win, isVisible: () => item.visible, getSession: () => item.getSession(), getSocket: () => item.socket });
    watchTerminal({ win, frame: item.el, getSession: () => item.getSession() });
    // Only the user or the workbench hands a terminal the keyboard. ttyd also focuses its
    // terminal whenever it (re)connects, in view or not: that one is taken back.
    win.addEventListener('focus', () => {
      if (!item.visible || (item.opening && (!hooks.isActive(item.tabId) || typing(item.held)))) hooks.stray(item.el, item.held);
      else hooks.focus(item.tabId);
    });
    // Links in terminal output open the way links in the app do. xterm's link addon opens a
    // blank window first and then sets its address.
    win.open = (url) => {
      if (url) openExternal(String(url));
      return url ? null : { opener: null, location: { set href(next) { openExternal(String(next)); } } };
    };
    // ttyd reconnects with the URL it booted with. Point that at the current name, so a
    // renamed session is re-attached instead of the old name being recreated.
    const Native = win.WebSocket;
    win.WebSocket = class extends Native {
      constructor(url, protocols) {
        const next = new URL(url, win.location.href);
        if (next.searchParams.has('arg')) next.searchParams.set('arg', item.getSession());
        super(next.href, protocols);
        item.socket = this;
        // ttyd's own socket (the page of another machine's terminal reconnects by itself).
        this.ttyd = /\/ws$/.test(next.pathname) && !next.searchParams.has('t');
        if (this.ttyd) {
          super.addEventListener('open', () => {
            if (item.socket !== this) return;
            item.attached = true;
            item.pulse.stop();
            item.link.opened();
          });
          super.addEventListener('message', () => { if (item.socket === this) item.pulse.heard(); });
          // A socket that never opened closes as well.
          super.addEventListener('close', () => {
            if (item.socket !== this) return;
            item.pulse.stop();
            item.link.lost(() => (this.again ? this.again() : reload(item)));
          });
        }
        // ttyd sets its options, the theme among them, when the server sends them (message
        // type '2') after every connect: see-through is applied again after that.
        const prefs = (e) => {
          if (typeof e.data === 'string' || new Uint8Array(e.data, 0, 1)[0] !== 0x32) return;
          this.removeEventListener('message', prefs);
          setTimeout(() => { item.look = undefined; glass(item); }, 0);
        };
        this.addEventListener('message', prefs);
        // Added before ttyd's own listener, so it sees where the keyboard was.
        this.addEventListener('open', () => {
          item.held = document.activeElement;
          item.opening = true;
          // ttyd focuses its terminal now. The app has given the keyboard already ("ready") or has
          // a reason not to: a menu is open (it closes when a frame takes the focus), somebody is
          // typing elsewhere, or it is a phone. So that one call does nothing.
          const { term } = win;
          const own = term && Object.getOwnPropertyDescriptor(term, 'focus');
          if (term) term.focus = () => {};
          setTimeout(() => {
            item.opening = false;
            item.held = null;
            if (own) Object.defineProperty(term, 'focus', own); else if (term) delete term.focus;
            if (item.wanted) term?.focus();
            item.wanted = false;
          }, 0);
        });
      }
      send(data) {
        super.send(data);
        // ttyd's message type '0': keys. A size (or the greeting) says nothing about an answer.
        if (this.ttyd && typeof data !== 'string' && new Uint8Array(data.buffer || data, data.byteOffset || 0, 1)[0] === 0x30) item.pulse.typed();
      }
      // ttyd stops reconnecting by itself after an error, and then waits for the Enter key. It
      // is not told of errors, and hears of a close only when it is time to connect again: as
      // a close it answers by reconnecting at once.
      addEventListener(type, fn, options) {
        if (!this.ttyd || (type !== 'error' && type !== 'close')) return super.addEventListener(type, fn, options);
        if (type === 'close') this.again = () => fn.call(this, { code: 1006, reason: '', wasClean: false, target: this });
        return undefined;
      }
    };
    // ttyd creates its xterm only after fetching a token, which is later than the load event.
    let tries = 300;
    const whenTerm = () => {
      if (!item.el.isConnected || items.get(item.tabId) !== item) return;
      const term = item.el.contentWindow?.term;
      if (term) {
        item.size.attach(term);
        patchTerm({ term, win, isWatched: () => hooks.isWatched(item.tabId) });
        hooks.ready(item.tabId);
      } else if (tries-- > 0) setTimeout(whenTerm, 100);
      // A page without a terminal (the proxy's answer while the server restarts).
      else if (!item.link.waiting) item.link.lost(() => reload(item));
    };
    whenTerm();
  }

  function panel(tabId, def, rect) {
    let item = items.get(tabId);
    if (item) return item;
    const el = h('div', { class: 'content panel-tab', id: 'content-' + tabId, role: 'tabpanel', tabindex: '-1' });
    // Working in a view focuses its pane or window, as a click in a terminal does.
    el.addEventListener('pointerdown', () => hooks.focus(tabId), true);
    el.addEventListener('focusin', () => hooks.focus(tabId));
    root.append(el);
    item = { tabId, kind: 'panel', el, visible: false, rect: '', shownAt: ++clock, instance: null };
    items.set(tabId, item);
    if (rect) place(tabId, rect);
    try {
      item.instance = def.mount(el) || null;
    } catch (e) {
      console.error(e);
      el.append(h('p', { class: 'pad muted', text: e.message }));
    }
    return item;
  }

  function place(tabId, rect) {
    const item = items.get(tabId);
    if (!item) return;
    const key = rect.left + ' ' + rect.top + ' ' + rect.width + ' ' + rect.height;
    if (item.rect === key) return;
    item.rect = key;
    const style = item.el.style;
    style.left = rect.left + 'px';
    style.top = rect.top + 'px';
    style.width = rect.width + 'px';
    style.height = rect.height + 'px';
  }

  function setVisible(tabId, on) {
    const item = items.get(tabId);
    if (!item || item.visible === on) return;
    item.visible = on;
    item.el.classList.toggle('on', on);
    if (!on) return;
    item.shownAt = ++clock;
    item.size?.shown();
    item.pulse?.look();
  }

  function remove(tabId) {
    const item = items.get(tabId);
    if (!item) return;
    items.delete(tabId);
    item.size?.stop();
    item.link?.stop();
    item.pulse?.stop();
    try { item.instance?.destroy?.(); } catch (e) { console.error(e); }
    item.el.remove();
  }

  // Least recently shown terminals are unloaded first; tmux keeps them running. `keep`
  // names hidden ones that must stay connected (minimised windows).
  function evict(keep = new Set()) {
    const terms = [...items.values()].filter((i) => i.kind === 'terminal');
    let extra = terms.length - MAX_LIVE_TERMINALS;
    if (extra <= 0) return;
    for (const item of terms.filter((i) => !i.visible && !keep.has(i.tabId)).sort((a, b) => a.shownAt - b.shownAt)) {
      remove(item.tabId);
      if (--extra <= 0) break;
    }
  }

  // Overlapping windows order their contents; panes never overlap and need no order.
  function stack(tabId, z) {
    const item = items.get(tabId);
    const value = z === null ? '' : String(z);
    if (item && item.el.style.zIndex !== value) item.el.style.zIndex = value;
  }

  const termOf = (tabId) => {
    const item = items.get(tabId);
    try { return item?.kind === 'terminal' ? item.el.contentWindow.term || null : null; } catch (e) { return null; }
  };

  function focus(tabId) {
    const item = items.get(tabId);
    if (!item || !item.visible) return;
    if (item.kind === 'panel') {
      if (item.el.contains(document.activeElement)) return;
      if (item.instance?.focus) item.instance.focus();
      else item.el.focus({ preventScroll: true });
      return;
    }
    if (cover?.(tabId, true)) return;
    const term = termOf(tabId);
    // Not item.el.focus(): Chrome then keeps naming that frame as the focused one after a
    // click in another terminal, and a dialog closed later would give the keyboard back to it.
    item.el.contentWindow?.focus();
    if (item.opening) item.wanted = true; // see the 'open' listener
    else term?.focus?.();
  }

  function applyFontSize() {
    for (const item of [...items.values()]) {
      if (item.kind !== 'terminal') continue;
      const term = termOf(item.tabId);
      if (term && term.options && term.fit) {
        term.options.fontSize = settings.fontSize;
        item.size.request();
      } else {
        reload(item);
      }
    }
  }

  return {
    terminal, panel, place, stack, setVisible, remove, evict, termOf, focus, applyFontSize,
    get: (tabId) => items.get(tabId),
    has: (tabId) => items.has(tabId),
    ids: () => [...items.keys()],
    liveTerminals: () => [...items.values()].filter((i) => i.kind === 'terminal').length,
  };
}
