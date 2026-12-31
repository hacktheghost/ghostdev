// Plugins in the interface: their panels, their themes, the section of the settings that adds
// and removes them, and the palette. docs/plugins.md.
import { h } from '../core/dom.js';
import { get } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { subscribe } from '../core/live.js';
import { chooseTheme, currentTheme } from '../core/theme.js';
import { addStrings, has, t } from '../i18n/index.js';
import { COMMANDS } from '../app/commands.js';
import { addPaletteSource } from '../palette/index.js';
import { openSettings } from '../settings/surface.js';
import { failTexts } from '../ui/toast.js';
import strings from './i18n.js';
import { errorKey, themeOf, themesIn } from './model.js';
import { panelId, panelOf } from './panel.js';
import { buildSection, buildThemeRow } from './section.js';

const news = createEmitter();
let view = null; // the last answer of GET /plugins
let asked = 0;
const registered = new Map(); // plugin id -> panel id

export const state = {
  view: () => view,
  find: (id) => view?.plugins.find((p) => p.id === id) || null,
  watch: (fn) => news.on('change', fn),
  load,
};

async function load() {
  const mine = ++asked;
  let next;
  try { next = await get('plugins', null, { timeout: 15000 }); } catch (e) {
    if (e.status === 404) return null; // a server without plugins
    throw e;
  }
  if (mine === asked) { view = next; news.emit('change', view); }
  return view;
}

// The theme in use follows its plugin: another version, or none.
function followTheme() {
  const now = currentTheme();
  if (!now) return;
  const plugin = themesIn(view.plugins).find((p) => p.id === now.plugin);
  if (!plugin) chooseTheme(null);
  else if (plugin.digest !== now.digest) chooseTheme(themeOf(plugin));
}

export function init({ register, unregister }) {
  addStrings(strings);
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/plugins.css?v=3.0.0' }));
  failTexts.push((e) => { const said = errorKey(e, has); return said ? t(said.key, said.vars) : null; });
  buildSection(state);
  buildThemeRow(state);
  COMMANDS.push({ id: 'plugins.add', title: () => t('pl_add'), icon: 'plus', run: () => openSettings('plugins', 'pl-location') });
  addPaletteSource(() => {
    const themes = view ? themesIn(view.plugins) : [];
    if (!themes.length) return [];
    const entry = (id, name, pick) => ({ id: 'theme:' + id, group: 'setting', title: t('pl_useTheme', { name }), icon: 'palette', run: pick });
    return [entry('own', t('pl_themeOwn'), () => chooseTheme(null)), ...themes.map((p) => entry(p.id, p.name, () => chooseTheme(themeOf(p))))];
  });
  state.watch(() => {
    const wanted = view.panels ? view.plugins.filter((p) => p.enabled && p.panel) : [];
    for (const [id, panel] of registered) if (!wanted.some((p) => p.id === id)) { registered.delete(id); unregister(panel); }
    for (const p of wanted) {
      if (registered.has(p.id)) continue;
      registered.set(p.id, panelId(p.id));
      register(panelOf(p, { current: () => state.find(p.id), watch: state.watch }));
    }
    followTheme();
  });
  const quiet = () => load().catch((e) => console.warn('Plugins not listed:', e.message));
  subscribe('plugins', quiet);
  quiet();
}
