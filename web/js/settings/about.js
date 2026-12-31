// Settings, About: the product, its versions and publisher, what is new, the licences of others,
// and the text for a support request. Facts about the publisher come from the server
// (server/data/publisher.json); one that is missing is not shown.
import { $, h, icon, setText } from '../core/dom.js';
import { get } from '../core/api.js';
import { openExternal } from '../core/external.js';
import { myRole } from '../core/role.js';
import strings from '../i18n/about.js';
import { lang, onLang, t } from '../i18n/index.js';
import { render as markdown } from '../chat/markdown.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail } from '../ui/toast.js';
import { diagnosticsText, headline, noticeGroups, plainLinks } from './about-model.js';
import { addToSection, onShown, openSettings } from './surface.js';

let about = null, components = null, asking = null;

const text = (key, tag = 'span', props = {}) => h(tag, { ...props, 'data-i18n': key, text: t(key) });
const errorText = (e) => t('about_failed', { error: e?.message || String(e) });

// ---- the product ----

function renderHead() {
  if (!about) return;
  const { publisher: p, version, commit, desktop } = about;
  setText($('about-name'), p.product);
  setText($('about-summary'), p.summary === strings.about_summary[0] ? t('about_summary') : p.summary || '');
  const facts = [
    ['about_version', version], ['about_build', commit],
    ['about_desktop', desktop && (p.signed ? desktop.version : t('about_unsigned', { version: desktop.version }))], ['about_publisher', p.legalName || p.publisher],
  ].filter(([, value]) => value);
  $('about-facts').replaceChildren(...facts.flatMap(([key, value]) => [h('dt', { text: t(key) }), h('dd', { text: value })]));
  setText($('about-copyright'), p.copyright || '');
  const links = [['about_website', p.website], ['about_source', p.repository], ['about_terms', p.terms], ['about_privacy', p.privacy]].filter(([, url]) => url);
  $('about-links').hidden = !links.length;
  $('about-links').replaceChildren(...links.map(([key, url]) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: t(key) })));
  $('about-contact').hidden = !p.supportUrl;
  const write = $('about-write');
  write.hidden = !p.supportEmail && !!p.supportUrl;
  if (!p.supportEmail) setText(write, t('about_noContact'));
  // The desktop application opens web addresses only: there the address is text to copy.
  else {
    const [before, after] = t('about_write', { email: '\n' }).split('\n');
    write.replaceChildren(before, window.ghostdevShell ? h('span', { class: 'about-address', text: p.supportEmail }) : h('a', { href: `mailto:${p.supportEmail}`, text: p.supportEmail }), after);
  }
}

// ---- parts that are read when they are opened ----

// A <details> whose content is loaded the first time, and again after a failure.
function lazy(id, title, hint, load, drawn = () => {}) {
  const body = h('div', { class: 'about-body' });
  let state = '';
  const box = h('details', { id, class: 'about-more', ontoggle: async () => {
    if (!box.open || state) return;
    state = 'loading';
    body.replaceChildren(text('about_loading', 'p', { class: 'field-hint' }));
    try { body.replaceChildren(...await load()); drawn(); state = 'done'; } catch (e) {
      body.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: errorText(e) }));
      state = '';
    }
  } }, h('summary', {}, icon('chevron'), h('span', {}, text(title), text(hint, 'small'))), body);
  return box;
}

function newsItem(entry) {
  const { head, rest } = headline(entry);
  const words = (source) => markdown(source, { openLink: openExternal });
  return h('li', {}, rest ? h('details', {}, h('summary', {}, ...words(head)), ...words(rest)) : words(head));
}
async function loadNews() {
  const { releases } = await get('about/news');
  return releases.map((r) => h('section', { class: 'about-release', lang: 'en' },
    h('h4', {}, r.version, h('small', {}, r.unreleased ? text('about_unreleased') : r.date || '')),
    r.intro && h('div', { class: 'about-intro' }, markdown(plainLinks(r.intro), { openLink: openExternal })),
    r.sections.map((s) => [h('h5', { text: s.title }), h('ul', {}, s.items.map(newsItem))])));
}

const groupName = (c) => t(`about_${c.group}`);
function componentRow(c) {
  const title = [h('span', { class: 'about-component', text: c.version ? `${c.name} ${c.version}` : c.name }),
    c.license ? h('small', { text: c.license }) : text('about_unknown', 'small', { class: 'is-open' })];
  const texts = h('div', {});
  const row = h('details', { ontoggle: async () => {
    if (!row.open || texts.childElementCount || !c.texts.length) return;
    try {
      const found = await Promise.all(c.texts.map((id) => get('about/notices/text', { id })));
      texts.replaceChildren(...found.map((f) => h('pre', { tabindex: '0', text: f.text })));
    } catch (e) { texts.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: errorText(e) })); }
  } }, h('summary', {}, ...title), c.note && h('p', { class: 'field-hint', lang: 'en', text: c.note }),
  c.url && h('p', {}, h('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.url })), texts);
  return h('li', {}, row);
}
function renderNotices() {
  const list = $('about-components');
  if (!list) return;
  const groups = noticeGroups(components, $('about-find').value, groupName);
  list.replaceChildren(...groups.map(([, items]) => h('section', {}, h('h5', { text: `${groupName(items[0])} (${items.length})` }), h('ul', {}, items.map(componentRow)))));
  if (!groups.length) list.append(text('about_none', 'p', { class: 'field-hint' }));
}
async function loadNotices() {
  ({ components } = await get('about/notices'));
  const find = h('input', { type: 'search', id: 'about-find', autocomplete: 'off', spellcheck: 'false', 'data-i18n-placeholder': 'about_find', placeholder: t('about_find'), 'aria-label': t('about_find'), oninput: renderNotices });
  return [find, h('div', { id: 'about-components' })];
}

// ---- support ----

async function diagnostics() {
  return diagnosticsText(await get('about/diagnostics', null, { timeout: 30000 }),
    { agent: navigator.userAgent, language: lang(), size: `${innerWidth}x${innerHeight}`, role: myRole() });
}
async function showReport() {
  const box = $('about-report-box');
  box.hidden = false;
  $('about-report').setAttribute('aria-expanded', 'true');
  setText($('about-diagnostics'), t('about_loading'));
  try { setText($('about-diagnostics'), await diagnostics()); } catch (e) { setText($('about-diagnostics'), errorText(e)); }
  box.scrollIntoView({ block: 'nearest' });
}
const copy = () => diagnostics().then((d) => copyWithToast(d, t('about_copied')), fail);

/** The palette's "Report a problem": About, with the text ready. */
export function reportProblem() {
  openSettings('about');
  showReport();
}

async function shown() {
  if (about || asking) return;
  asking = get('about');
  try { about = await asking; renderHead(); } catch (e) { setText($('about-summary'), errorText(e)); } finally { asking = null; }
}

export function initAbout() {
  addToSection('about',
    h('div', { id: 'about-head', class: 'about-head' },
      h('img', { src: 'brand/app-icon.svg', alt: '', width: '64', height: '64' }),
      h('div', {}, h('p', { id: 'about-name', class: 'about-name' }), h('p', { id: 'about-summary', class: 'field-hint' }),
        h('dl', { id: 'about-facts', class: 'shortcuts' }), h('p', { id: 'about-copyright', class: 'field-hint' }),
        h('p', { id: 'about-links', class: 'about-links', hidden: true }),
        text('about_marks', 'p', { id: 'about-marks', class: 'field-hint' }))),
    lazy('about-news', 'about_news', 'about_newsHint', loadNews),
    lazy('about-notices', 'about_notices', 'about_noticesHint', loadNotices, renderNotices),
    h('fieldset', { class: 'set-group' }, text('about_support', 'legend', { class: 'field-label' }),
      h('div', { class: 'auth-actions' },
        text('about_report', 'button', { type: 'button', class: 'btn', id: 'about-report', 'aria-expanded': 'false', 'aria-controls': 'about-report-box', onclick: showReport }),
        text('about_copy', 'button', { type: 'button', class: 'btn', id: 'about-copy', onclick: copy })),
      h('div', { id: 'about-report-box', class: 'about-report', hidden: true },
        h('pre', { id: 'about-diagnostics', tabindex: '0', lang: 'en' }),
        text('about_diagHint', 'p', { class: 'field-hint' }),
        text('about_contact', 'button', { type: 'button', class: 'btn primary', id: 'about-contact', hidden: true, onclick: async () => { await copy(); openExternal(about.publisher.supportUrl); } }),
        h('p', { id: 'about-write', class: 'field-hint' }))));
  onShown('about', shown);
  onLang(() => { renderHead(); renderNotices(); });
}
