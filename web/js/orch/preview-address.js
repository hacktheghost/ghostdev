// The rules of the preview browser that need no DOM: what its address bar accepts, the
// addresses it has shown, and the widths it offers.

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_HISTORY = 50;
// "localhost:5173/x", "http://127.0.0.1:3000", ":8080/x": a port of this machine, as a dev server prints it.
const LOCAL = /^(?:https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])?(?::(\d{1,5}))?(?=[/?#]|$)(.*)$/i;
const OTHER = /^([a-z][a-z0-9+.-]*:)?\/\//i;

// Viewport widths; 0 fills the panel.
export const WIDTHS = [
  { id: 'phone', px: 390, icon: 'or-phone' },
  { id: 'tablet', px: 768, icon: 'or-tablet' },
  { id: 'desktop', px: 0, icon: 'desktop' },
];

export const validPort = (port) => Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;

// What was typed -> { port, path, hash }, or null when it is not an address of a local port.
// `port` is the one in use, for text that names none ("/docs", "docs?x=1").
export function parseAddress(text, port) {
  let rest = String(text ?? '').trim();
  const local = LOCAL.exec(rest);
  if (local && (local[1] || local[2])) {
    if (local[2]) port = Number(local[2]);
    rest = local[3];
  } else if (OTHER.test(rest)) {
    return null; // another machine: only ports of the workspace are previewed
  }
  if (!validPort(port)) return null;
  let url;
  try {
    // One leading slash: "//host/x" would name another host.
    url = new URL('/' + rest.replace(/^[/\\]+/, ''), 'http://preview.invalid');
  } catch (e) {
    return null;
  }
  if (url.host !== 'preview.invalid') return null;
  return { port, path: url.pathname + url.search, hash: url.hash };
}

export const addressText = (entry) => (entry ? entry.path + (entry.hash || '') : '');

const same = (a, b) => !!a && !!b && a.port === b.port && a.path === b.path && (a.hash || '') === (b.hash || '');

// The addresses opened from the bar, like a browser's back and forward list.
export function createHistory() {
  let entries = [];
  let index = -1;
  return {
    current: () => entries[index] || null,
    canBack: () => index > 0,
    canForward: () => index < entries.length - 1,
    // Opening an address drops what "forward" led to; the same address again adds nothing.
    push(entry) {
      if (same(entries[index], entry)) return entries[index];
      entries = entries.slice(Math.max(0, index + 2 - MAX_HISTORY), index + 1);
      entries.push({ port: entry.port, path: entry.path, hash: entry.hash || '' });
      index = entries.length - 1;
      return entries[index];
    },
    // -1 back, 1 forward; null when there is nowhere to go.
    step(by) {
      const next = index + by;
      if (next < 0 || next >= entries.length) return null;
      index = next;
      return entries[index];
    },
    size: () => entries.length,
  };
}

// A short name for the program behind a port: "node server.js --port 3000" -> "node server.js".
export function commandLabel(command, max = 22) {
  const words = String(command || '').trim().split(/\s+/).filter(Boolean).map((w) => w.slice(w.lastIndexOf('/') + 1));
  const text = words.slice(0, 2).join(' ');
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
