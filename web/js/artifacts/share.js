// The dialog behind "Share by link": what a link gives away, making one, and ending it.
import { h, iconButton } from '../core/dom.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, openDialog } from '../ui/dialog.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail } from '../ui/toast.js';
import { whenFull } from '../orch/ui.js';
import { find, load, onChange, state } from './data.js';
import { isLoopback, shareUrl } from './model.js';

const DAYS = [1, 7, 30, null];
const daysText = (n) => (n === null ? t('ar_noEnd') : n === 1 ? t('ar_day') : t('ar_days', { n }));

export function openShare(id, version) {
  const body = h('div', { class: 'ar-share' });
  const dialog = createDialog('modal small ar-share-dialog', body);
  dialog.prepend(dialogHead(t('ar_share'), dialog, 'ar-share-title'));
  dialog.setAttribute('aria-labelledby', 'ar-share-title');
  // Kept while the dialog redraws.
  const what = h('select', { id: 'ar-share-version' }, h('option', { value: String(version), text: t('ar_shareFixed', { n: version }) }), h('option', { value: '', text: t('ar_shareNewest') }));
  const until = h('select', { id: 'ar-share-days' }, DAYS.map((n) => h('option', { value: n === null ? '' : String(n), text: daysText(n) })));
  until.value = '7';

  const act = async (button, path, data, after) => {
    button.disabled = true;
    try {
      const r = await post(path, data);
      await load();
      after?.(r);
    } catch (e) { fail(e); } finally { button.disabled = false; }
  };
  const button = (text, kind, run) => {
    const el = h('button', { type: 'button', class: ('btn ' + kind).trim(), text });
    el.addEventListener('click', () => run(el));
    return el;
  };
  const urlOf = (link) => shareUrl(link.path, state.links.origin, document.baseURI);

  function row(link) {
    const url = urlOf(link);
    const about = [link.version === null ? t('ar_shareNewest') : t('ar_shareFixed', { n: link.version }),
      !link.live ? t('ar_expired') : link.expires ? t('ar_until', { when: whenFull(link.expires) }) : t('ar_noEnd')].join(' · ');
    const address = h('input', { type: 'text', class: 'ar-url', readonly: true, value: url, 'aria-label': t('ar_address'), onfocus: (e) => e.target.select() });
    return h('li', { class: 'ar-link' + (link.live ? '' : ' is-over'), dataset: { link: link.id } },
      h('div', { class: 'ar-link-line' }, address, link.live ? iconButton('copy', t('ar_copy'), () => copyWithToast(url, t('ar_copied'))) : null),
      h('div', { class: 'ar-link-line' }, h('span', { class: 'ar-link-about', text: about }), button(t('ar_withdraw'), 'or-mini ar-withdraw', (el) => act(el, 'artifacts/unshare', { id, link: link.id }))));
  }

  function render() {
    const a = find(id);
    if (!a) { dialog.close(); return; }
    const { enabled, locked } = state.links;
    if (!enabled) {
      body.replaceChildren(h('p', { text: t(locked ? 'ar_linksLocked' : 'ar_linksOff') }), ...(locked ? [] : [h('p', { class: 'field-hint', text: t('ar_shareWhat') }),
        h('div', { class: 'ar-share-actions' }, button(t('ar_linksOn'), 'primary ar-links-on', (el) => act(el, 'artifacts/links', { enabled: true }, () => what.focus())))]));
      return;
    }
    body.replaceChildren(
      h('p', { class: 'field-hint', text: t('ar_shareWhat') }),
      ...(isLoopback(shareUrl('', state.links.origin, document.baseURI)) ? [h('p', { class: 'ar-warn', text: t('ar_loopback') })] : []),
      h('label', { class: 'field' }, h('span', { text: t('ar_shareVersion') }), what),
      h('label', { class: 'field' }, h('span', { text: t('ar_shareUntil') }), until),
      h('div', { class: 'ar-share-actions' }, button(t('ar_create'), 'primary ar-create', (el) => act(el, 'artifacts/share',
        { id, version: what.value ? Number(what.value) : null, days: until.value ? Number(until.value) : null },
        (link) => body.querySelector(`[data-link="${link.id}"] .ar-url`)?.focus()))),
      a.links.length ? h('ul', { class: 'ar-links' }, [...a.links].reverse().map(row)) : '',
      h('div', { class: 'ar-share-foot' }, button(t('ar_linksStop'), 'or-mini ar-links-off', (el) => act(el, 'artifacts/links', { enabled: false }))));
  }
  const off = onChange(render);
  dialog.addEventListener('close', off);
  render();
  openDialog(dialog);
}
