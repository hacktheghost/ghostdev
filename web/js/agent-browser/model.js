// The rules of the agent browser's panel that need no DOM: who is driving, how the picture is
// fitted, and how a mouse, a finger and a keyboard become input for the page. Pure.

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

// ---- who drives ----

/*
 * What the panel shows: unavailable, closed, starting, agent (at work now), idle (the agent's,
 * nothing going on), you (this panel drives) or other (another panel of the user does).
 */
export function driver(state, viewer) {
  if (!state) return 'loading';
  if (!state.running) return state.available === false ? 'unavailable' : state.starting ? 'starting' : 'closed';
  if (state.control === 'user') return state.driver && state.driver === viewer ? 'you' : 'other';
  return state.acting ? 'agent' : 'idle';
}

// Verbs of `ghostdev browser` with a sentence of their own (i18n ab_did_<verb>).
export const VERBS = ['open', 'click', 'hover', 'type', 'press', 'select', 'scroll', 'back', 'forward', 'reload', 'resize', 'tab', 'snapshot', 'screenshot', 'console', 'network', 'eval', 'wait', 'close', 'memory'];
export function lastAction(last) {
  if (!last || !last.did) return null;
  if (!VERBS.includes(last.verb)) return { text: last.did };
  const target = String(last.target || '');
  return { key: 'ab_did_' + last.verb, vars: { target: target.length > 60 ? target.slice(0, 59) + '…' : target } };
}

// ---- the picture ----

/*
 * Where the page's picture goes in a box: all of it, at the top, never enlarged past its own size.
 * With an on-screen keyboard open the box is a slit; `keep` is the scale from before, and the
 * part around `focus` (0..1 of the page's height) stays in sight instead of the whole shrinking.
 */
export function fit(box, page, { keep = 0, focus = 0.5 } = {}) {
  const contain = Math.min(1, box.width / page.width, box.height / page.height) || 0;
  const scale = keep > contain ? Math.min(keep, box.width / page.width) : contain;
  const width = Math.round(page.width * scale), height = Math.round(page.height * scale);
  const top = height <= box.height ? 0 : Math.round(clamp(box.height / 2 - focus * height, box.height - height, 0));
  return { scale, width, height, left: Math.round((box.width - width) / 2), top };
}

// The size a page gets to fill a box exactly, within what the server takes.
export const sizeFor = (box) => `${clamp(Math.round(box.width), 240, 2560)}x${clamp(Math.round(box.height), 240, 2560)}`;

export function pointIn(rect, x, y) {
  if (!rect.width || !rect.height) return null;
  const at = { x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height };
  return { x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1), inside: at.x >= 0 && at.x <= 1 && at.y >= 0 && at.y <= 1 };
}

// ---- keyboard ----

// Alt 1, Control 2, Meta 4, Shift 8. The browser runs on the server, where Control is what
// Command is here.
export const modsOf = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey || e.metaKey ? 2 : 0) | (e.shiftKey ? 8 : 0);

/*
 * A keydown or keyup as input; null when the key must reach the text field instead: an input
 * method at work, an on-screen keyboard (which names no key), or paste.
 */
export function keyInput(e, down) {
  if (e.isComposing || e.keyCode === 229 || ['Unidentified', 'Process', 'Dead', ''].includes(e.key)) return null;
  const mods = modsOf(e);
  if ((mods & 2) && !(mods & 1) && String(e.key).toLowerCase() === 'v') return null;
  const printable = [...e.key].length === 1;
  // AltGr and Option write a character; as a combination the page would see a shortcut.
  const third = printable && (e.getModifierState?.('AltGraph') || ((mods & 3) === 1 && e.key.charCodeAt(0) > 126));
  if (third) return down ? { t: 'text', text: e.key } : { t: 'none' };
  return { t: 'key', down, key: e.key, code: e.code || '', vk: e.keyCode || 0, mods, text: printable ? e.key : e.key === 'Enter' ? '\r' : '', repeat: !!e.repeat };
}

const press = (key, code, vk, text = '') => [{ t: 'key', down: true, key, code, vk, mods: 0, text }, { t: 'key', down: false, key, code, vk, mods: 0 }];
export const KEYS = {
  Tab: press('Tab', 'Tab', 9), Escape: press('Escape', 'Escape', 27), Enter: press('Enter', 'Enter', 13, '\r'), Backspace: press('Backspace', 'Backspace', 8),
  ArrowLeft: press('ArrowLeft', 'ArrowLeft', 37), ArrowUp: press('ArrowUp', 'ArrowUp', 38), ArrowRight: press('ArrowRight', 'ArrowRight', 39), ArrowDown: press('ArrowDown', 'ArrowDown', 40),
};

/*
 * On-screen keyboards rewrite the word being typed. What the field held and holds now becomes
 * the keys that turn the one into the other: Backspace for what went, text for what came.
 */
export function editInput(before, after) {
  const a = [...before], b = [...after];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  const out = [];
  for (let i = same; i < a.length; i++) out.push(...KEYS.Backspace);
  b.slice(same).join('').split('\n').forEach((line, i) => {
    if (i) out.push(...KEYS.Enter);
    if (line) out.push({ t: 'text', text: line });
  });
  return out;
}

// ---- a finger ----

export const TAP_MOVE = 8, HOLD_MS = 450;
const GLIDE_MS = 325, GLIDE_MIN = 0.02; // px per ms

/*
 * One finger on the picture. A tap is a click, a drag scrolls and glides on when let go, a
 * hold and then a drag drags (text, sliders). `scale` is screen pixels per page pixel, so the
 * page follows the finger. Each call returns the input to send.
 */
export function createTouch({ scale = () => 1 } = {}) {
  let start = null, mode = '', trail = [];
  const at = (p) => ({ x: p.x, y: p.y });
  return {
    mode: () => mode,
    down(p) { start = p; mode = 'maybe'; trail = [p]; return []; },
    // The finger has been still for HOLD_MS.
    hold() {
      if (mode !== 'maybe') return [];
      mode = 'drag';
      return [{ t: 'move', ...at(start) }, { t: 'down', ...at(start), button: 'left', clicks: 1 }];
    },
    move(p) {
      if (!start) return [];
      if (mode === 'drag') return [{ t: 'move', ...at(p), button: 'left' }];
      const last = trail[trail.length - 1];
      if (mode === 'maybe') {
        if (Math.hypot(p.px - start.px, p.py - start.py) < TAP_MOVE) return [];
        mode = 'scroll';
      }
      trail = [...trail.filter((q) => p.time - q.time < 100), p];
      const s = scale() || 1;
      const dx = (last.px - p.px) / s, dy = (last.py - p.py) / s;
      return dx || dy ? [{ t: 'wheel', ...at(start), dx, dy }] : [];
    },
    // -> { input, glide }: glide is the speed (page px per ms) to go on with, or null.
    up(p) {
      const was = mode, from = start;
      start = null;
      mode = '';
      if (was === 'maybe') return { input: [{ t: 'move', ...at(from) }, { t: 'down', ...at(from), button: 'left', clicks: 1 }, { t: 'up', ...at(from), button: 'left', clicks: 1 }], glide: null };
      if (was === 'drag') return { input: [{ t: 'up', ...at(p), button: 'left', clicks: 1 }], glide: null };
      const first = trail.find((q) => p.time - q.time < 100);
      const ms = first ? p.time - first.time : 0;
      if (was !== 'scroll' || ms < 8) return { input: [], glide: null };
      const s = scale() || 1;
      const glide = { x: from.x, y: from.y, vx: (first.px - p.px) / ms / s, vy: (first.py - p.py) / ms / s };
      return { input: [], glide: Math.hypot(glide.vx, glide.vy) > 0.15 ? glide : null };
    },
    cancel(p) { const was = mode; start = null; mode = ''; return was === 'drag' ? [{ t: 'up', ...at(p), button: 'left', clicks: 1 }] : []; },
  };
}

// The next piece of a glide after `ms`: { input, glide } with glide null once it has come to rest.
export function glideStep(glide, ms) {
  const keep = Math.exp(-ms / GLIDE_MS);
  const reach = GLIDE_MS * (1 - keep);
  const next = { ...glide, vx: glide.vx * keep, vy: glide.vy * keep };
  return { input: [{ t: 'wheel', x: glide.x, y: glide.y, dx: glide.vx * reach, dy: glide.vy * reach }], glide: Math.hypot(next.vx, next.vy) > GLIDE_MIN ? next : null };
}

// ---- sending ----

// Adds input to what waits: moves replace each other and wheels add up, everything else keeps
// its place, so a slow connection falls behind by one request, not by a hundred.
export function enqueue(queue, events) {
  for (const e of events) {
    if (e.t === 'none') continue;
    const last = queue[queue.length - 1];
    if (last && e.t === 'move' && last.t === 'move' && last.button === e.button) queue[queue.length - 1] = e;
    else if (last && e.t === 'wheel' && last.t === 'wheel' && !last.mods === !e.mods) queue[queue.length - 1] = { ...e, dx: last.dx + e.dx, dy: last.dy + e.dy };
    else if (last && e.t === 'text' && last.t === 'text' && last.text.length + e.text.length < 20000) queue[queue.length - 1] = { t: 'text', text: last.text + e.text };
    else queue.push(e);
  }
  return queue;
}

/*
 * One request at a time, in order. `post(events)` sends a batch; when it fails, what waits is
 * dropped (typing into a page that is not there any more helps nobody) and `failed` hears why.
 */
export function createOutbox(post, failed = () => {}) {
  let queue = [], busy = false;
  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) await post(queue.splice(0, 200));
    } catch (e) { queue = []; failed(e); } finally { busy = false; }
  }
  return { push(events) { enqueue(queue, events); return pump(); }, clear() { queue = []; } };
}

// ---- addresses ----

// What the address bar shows of a page: nothing for the empty one, and a dev server as its
// terminal prints it. The server reads either form the same way.
export const shownUrl = (url) => (!url || url === 'about:blank' ? '' : url.replace(/^http:\/\/(?=(localhost|127\.0\.0\.1):\d)/, ''));

// A page of this machine, as the preview browser (and its element picker) opens it; else null.
export function localPage(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== 'http:' || !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/.test(u.hostname)) return null;
  const port = Number(u.port);
  return port >= 1024 ? { port, path: u.pathname + u.search, hash: u.hash } : null;
}

// ---- errors and settings ----

// The key and values that say a refusal of the server in the user's language, or null.
export function errorKey(e, has) {
  const code = String(e?.data?.code || e?.code || '');
  if (!code.startsWith('browser.')) return null;
  const params = e.data?.params || e.params || {};
  const key = 'ab_e_' + code.slice(8) + (params.reason ? '_' + params.reason : '');
  const plain = 'ab_e_' + code.slice(8);
  return has(key) ? { key, vars: params } : has(plain) ? { key: plain, vars: params } : null;
}

// The allowlist as typed: one per line, commas and "#" comments allowed.
export const readList = (text) => [...new Set(String(text).split('\n').flatMap((line) => line.replace(/(^|\s)#.*/, '').split(/[\s,]+/)).filter(Boolean))];
