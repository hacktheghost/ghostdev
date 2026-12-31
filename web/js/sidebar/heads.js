// The headings of the scopes: open and shut, how many things are in one, how many need the user
// (also while it is shut), and its menu.
import { $, setAttr, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { openMenu } from '../ui/menu.js';

const VIEWS = [['all', 'dots'], ['work', 'terminal'], ['needs', 'bell']];

/*
 * open: { shut: Set, view: { scope: 'work' | 'needs' } }, saved by `changed()`.
 * go(scope): to the first thing that needs the user; items(scope): what its menu adds.
 */
export function createHeads(scopes, { open, changed, go, items }) {
  const label = (id) => t('scp_' + id);
  const setView = (id, view) => {
    if (view === 'all') delete open.view[id]; else open.view[id] = view;
    changed();
  };
  for (const id of scopes) {
    $('fold-' + id).addEventListener('click', () => {
      if (open.shut.has(id)) open.shut.delete(id); else open.shut.add(id);
      changed();
    });
    $('asks-' + id).addEventListener('click', () => go(id));
    $('view-' + id).addEventListener('click', () => { setView(id, 'all'); $('fold-' + id).focus(); });
    $('more-' + id).addEventListener('click', () => openMenu([
      { header: t('scp_show') },
      ...VIEWS.map(([view]) => ({ label: t('scp_' + view), checked: (open.view[id] || 'all') === view, action: () => setView(id, view) })),
      '-',
      ...items(id),
    ], $('more-' + id)));
  }
  return {
    /** Whether the rows of a scope are drawn. */
    shows: (id, query) => query !== '' || !open.shut.has(id),
    /** state: { count, asks, rows: how many are drawn, query, none: what to say of an empty scope } */
    paint(id, { count, asks, rows, query, none }) {
      const shown = query !== '' || !open.shut.has(id);
      const name = label(id);
      const fold = $('fold-' + id);
      setAttr(fold, 'aria-expanded', String(shown));
      setText(fold.querySelector('.side-n'), count || '');
      const badge = $('asks-' + id);
      badge.hidden = !asks;
      setText(badge, asks > 99 ? '99+' : asks || '');
      const say = asks ? t('scp_needsN', { n: asks, name }) : null;
      setAttr(badge, 'aria-label', say);
      setAttr(badge, 'title', say);
      setAttr($('more-' + id), 'aria-label', t('scp_optionsOf', { name }));
      setAttr($('more-' + id), 'title', t('options'));
      const view = query ? null : open.view[id];
      const line = $('view-' + id);
      line.hidden = !view || !shown;
      if (view) { setText(line, t('scp_' + view)); setAttr(line, 'title', t('scp_showAll')); setAttr(line, 'aria-label', `${t('scp_' + view)}. ${t('scp_showAll')}`); }
      const empty = $('none-' + id);
      const text = !shown || rows || query ? '' : view === 'work' ? t('scp_noneWork') : view === 'needs' ? t('scp_noneNeeds') : none || '';
      empty.hidden = !text;
      setText(empty, text);
    },
  };
}
