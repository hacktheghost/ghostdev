// The first hour on a server that had crews before it closed anything by itself: who would be
// closed and when, with a way to keep them, crew by crew (GET crews/release/first).
import { get, post } from '../../core/api.js';
import { h } from '../../core/dom.js';
import { atLeast } from '../../core/role.js';
import { t } from '../../i18n/index.js';
import { button, listText, when } from '../ui.js';
import { failText } from '../text.js';
import * as data from './data.js';
import { outlook } from './model.js';

const NAMES = 6;
const EVERY_MS = 60000;

/** The panel; its element is hidden while there is nothing to say. */
export function createFirst() {
  const el = h('section', { class: 'cr-first', hidden: true, 'aria-label': t('or_fiTitle') });
  let shown = '';
  let alive = true;
  let soon = 0;

  async function act(control, path, body) {
    control.disabled = true;
    try { paint(await post(path, body)); data.loadCrews(); } catch (e) { control.disabled = false; failText(e); }
  }
  function crewLine(crew) {
    const { soon: due, later } = outlook(crew);
    const words = [
      ...due.slice(0, NAMES).map((a) => t('or_fiAt', { name: a.name, time: when(a.at) })),
      due.length > NAMES ? t('or_fiMore', { n: due.length - NAMES }) : '',
      later ? t(later === 1 ? 'or_fiLaterOne' : 'or_fiLater', { n: later }) : '',
    ].filter(Boolean);
    const el_ = button(t(crew.kept ? 'or_fiUndo' : 'or_fiKeep'), () => act(el_, 'crews/release/keep', { crew: crew.crew, keep: !crew.kept }), { kind: 'or-mini' });
    el_.dataset.act = crew.kept ? 'undo' : 'keep';
    el_.setAttribute('aria-label', t(crew.kept ? 'or_fiUndoNamed' : 'or_fiKeepNamed', { name: crew.name }));
    return h('li', { dataset: { crew: crew.crew } },
      h('div', { class: 'cr-first-crew' }, h('strong', { text: crew.name }), h('span', { class: 'muted', text: crew.kept ? t('or_fiKept') : listText(words) })), el_);
  }
  function paint(view) {
    if (!alive) return;
    const sig = JSON.stringify([view, t('or_fiTitle')]);
    if (sig === shown) return;
    shown = sig;
    const held = el.contains(document.activeElement) ? document.activeElement.closest('[data-crew]')?.dataset.crew : null;
    const crews = view.crews.filter((c) => c.agents.length);
    el.hidden = !view.until || !crews.length;
    if (el.hidden) { el.replaceChildren(); return; }
    const ok = button(t('or_fiOk'), () => act(ok, 'crews/release/dismiss', {}));
    ok.dataset.act = 'dismiss';
    el.replaceChildren(h('h3', { text: t('or_fiTitle') }), h('p', { class: 'muted', text: t('or_fiNote', { time: when(view.until) }) }),
      h('ul', null, crews.map(crewLine)), h('div', { class: 'cr-first-end' }, ok));
    if (held) el.querySelector(`[data-crew="${CSS.escape(held)}"] button`)?.focus();
  }
  async function load() {
    soon = 0;
    if (!atLeast('owner')) return;
    try { paint(await get('crews/release/first')); } catch { /* an older server has no such hour */ }
  }
  const later = () => { if (!soon && !el.hidden) soon = setTimeout(load, 3000); };
  const off = data.on('missions', later);
  const clock = setInterval(() => { if (!document.hidden) load(); }, EVERY_MS);
  load();
  return { el, destroy() { alive = false; off(); clearInterval(clock); clearTimeout(soon); } };
}
