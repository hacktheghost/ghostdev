// Every user-visible string, in EN, ES, PT and FR. Each table maps key -> [en, es, pt, fr].
import common from './common.js';
import shell from './shell.js';
import workspaces from './workspaces.js';
import files from './files.js';
import windows from './windows.js';
import auth from './auth.js';
import fx from './fx.js';
import relay from './relay.js';
import accounts from './accounts.js';
import machines from './machines.js';
import roots from './roots.js';
import browse from './browse.js';
import people from './people.js';
import update from './update.js';
import providers from './providers.js';
import about from './about.js';
import scopes from './scopes.js';

export const LANGS = ['en', 'es', 'pt', 'fr'];
const KEY = 'ghost.dev.lang';
export const tables = [common, shell, workspaces, files, windows, auth, fx, relay, accounts, machines, roots, browse, people, update, providers, about, scopes];
const strings = Object.assign(Object.create(null), ...tables);
const listeners = new Set();

function initialLang() {
  try {
    const saved = localStorage.getItem(KEY);
    if (LANGS.includes(saved)) return saved;
  } catch (e) { /* storage blocked */ }
  const nav = (globalThis.navigator?.language || 'en').slice(0, 2).toLowerCase();
  return LANGS.includes(nav) ? nav : 'en';
}

let current = initialLang();
export const lang = () => current;

export function setLang(next) {
  if (!LANGS.includes(next) || next === current) return;
  current = next;
  try { localStorage.setItem(KEY, next); } catch (e) { /* storage blocked */ }
  applyI18n();
  for (const fn of [...listeners]) fn(next);
}
export const onLang = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

// Unknown keys come back unchanged, so a missing string is visible rather than blank.
export function t(key, vars = {}) {
  const row = strings[key];
  const text = row ? row[LANGS.indexOf(current)] : key;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}
export const has = (key) => key in strings;

// Panels can bring their own strings: {key: [en, es, pt, fr]}. Existing keys win.
export function addStrings(table) {
  for (const [key, row] of Object.entries(table || {})) if (!(key in strings) && Array.isArray(row)) strings[key] = row;
}

export function applyI18n(root = document) {
  document.documentElement.lang = current;
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-label]')) {
    el.setAttribute('aria-label', t(el.dataset.i18nLabel));
    el.title = t(el.dataset.i18nLabel);
  }
  for (const el of root.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
    el.setAttribute('aria-label', el.placeholder);
  }
}
