// The content layer: one element per tab (terminal iframe or panel view) in a flat
// container, positioned over the slot of the pane that shows it. Iframes are never moved
// in the DOM, because moving one reloads it; splitting and dragging only move rectangles.
import { h } from '../core/dom.js';
import { settings } from '../core/settings.js';
import { glassState, onBackground } from '../core/background.js';
import { openExternal } from '../core/external.js';
import { patchTerm } from './patches.js';
import { syncSize } from './size-sync.js';
import { watchImagePaste } from './paste-image.js';
import { machineOf } from '../machines/ids.js';

export const MAX_LIVE_TERMINALS = 12;

// The keyboard is in a field: something that loads or reconnects must not take it away.
export const typing = (el) => !!el?.matches?.('input:not([type="checkbox"], [type="radio"], [type="button"]), textarea, select, [contenteditable=""], [contenteditable="true"]');

// disableResizeOverlay: xterm's "143x51" readout would flash in every pane on each refit.
// A terminal of another machine is this app's own page (web/term), attached through this server.
const frameUrl = (session) => (machineOf(session) ? 'term/?machine=' + machineOf(session) + '&arg=' : 'tty/?arg=') + encodeURIComponent(session) + '&disableResizeOverlay=true' + (settings.fontSize ? '&fontSize=' + settings.fontSize : '');

// Something can stand in front of a terminal (the chat view of its session): it then takes
// the focus meant for that terminal. `cover(tabId, focus)` says whether it does.
let cover = null;
export const setCover = (fn) => { cover = fn; };
export const covered = (tabId) => !!cover?.(tabId, false);

export function createContentLayer(root, hooks) {
  const items = new Map();
  let clock = 0;
  onBackground(() => { for (const item of items.values()) if (item.kind === 'terminal') glass(item); });

  // A see-through terminal draws no background of its own: the element behind it carries the
  // tint (.content), and xterm renders its text for a clear canvas. Changes apply live.
  function glass(item) {
    let term, doc;
    try {
      term = item.el.contentWindow.term;
      doc = item.el.contentDocument;
    } catch (e) { return; }
    const on = glassState().seeThrough;
    if (!term?.options || !doc?.body || on === item.glass) return;
    const theme = term.options.theme || {};
    if (on) item.solid = theme.background;
    else if (item.solid === undefined) return; // never was see-through
    item.glass = on;
    term.options.allowTransparency = on;
    term.options.theme = { ...theme, background: on ? 'rgba(15, 17, 23, 0)' : item.solid, cursorAccent: theme.cursorAccent || item.solid };
    for (const el of [doc.documentElement, doc.body]) el.style.background = on ? 'transparent' : '';
    // Without the app's colour scheme Chrome backs a clear frame with white.
    doc.documentElement.style.colorScheme = on ? 'dark' : '';
  }

  function terminal(tabId, { getSession, title }) {
    let item = items.get(tabId);
    if (item) return item;
    const frame = h('iframe', { class: 'content terminal', title, src: frameUrl(getSession()), allow: 'clipboard-read; clipboard-write', id: 'content-' + tabId });
    item = { tabId, kind: 'terminal', el: frame, getSession, shownAt: ++clock, visible: false, rect: '' };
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
      return; // not same origin (a proxy error page, for instance)
    }
    win.document.addEventListener('keydown', hooks.stickyKey, true);
    win.document.addEventListener('beforeinput', hooks.stickyInput, true);
    win.document.addEventListener('pointerdown', () => hooks.pointerDown(item.tabId), true);
    item.size?.stop();
    item.size = syncSize({ win, isVisible: () => item.visible, getSession: () => item.getSession(), getSocket: () => item.socket });
    watchImagePaste({ win, frame: item.el, getSession: () => item.getSession() });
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
        // ttyd sets its options, the theme among them, when the server sends them (message
        // type '2') after every connect: see-through is applied again after that.
        const prefs = (e) => {
          if (typeof e.data === 'string' || new Uint8Array(e.data, 0, 1)[0] !== 0x32) return;
          this.removeEventListener('message', prefs);
          setTimeout(() => { item.glass = undefined; item.solid = undefined; glass(item); }, 0);
        };
        this.addEventListener('message', prefs);
        // Added before ttyd's own listener, so it sees where the keyboard was.
        this.addEventListener('open', () => {
          item.held = document.activeElement;
          item.opening = true;
          setTimeout(() => { item.opening = false; item.held = null; }, 0);
        });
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
  }

  function remove(tabId) {
    const item = items.get(tabId);
    if (!item) return;
    items.delete(tabId);
    item.size?.stop();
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
    term?.focus?.();
  }

  function applyFontSize() {
    for (const item of [...items.values()]) {
      if (item.kind !== 'terminal') continue;
      const term = termOf(item.tabId);
      if (term && term.options && term.fit) {
        term.options.fontSize = settings.fontSize;
        item.size.request();
      } else {
        // Replace the element rather than setting src, which would add a history entry.
        const fresh = item.el.cloneNode();
        fresh.src = frameUrl(item.getSession());
        fresh.addEventListener('load', () => hookFrame(item));
        item.el.replaceWith(fresh);
        item.el = fresh;
        item.glass = item.solid = undefined;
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
