// The activity of a mission: what happened, in order, with who did it and when.
import { h, setText } from '../../core/dom.js';
import { lang, t } from '../../i18n/index.js';
import { button, option, stateBlock } from '../ui.js';
import { actorsOf, FEED_GROUPS, filterFeed } from './model.js';
import { sentence } from './sentences.js';
import { portrait, words } from './ui.js';
import { mark } from './cards.js';

const clock = (at) => new Intl.DateTimeFormat(lang(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(at);

export function createFeed() {
  const prefs = { member: '', group: '' };
  const member = h('select', { class: 'cr-filter', 'data-filter': 'member' });
  const group = h('select', { class: 'cr-filter', 'data-filter': 'group' });
  const list = h('ol', { class: 'cr-feed-list' });
  const empty = h('div', { class: 'cr-feed-empty' });
  const truncated = h('p', { class: 'or-banner', hidden: true });
  const scroller = h('div', { class: 'cr-feed-scroll', tabindex: '0', role: 'log', 'aria-live': 'off' }, truncated, empty, list);
  const more = button('', () => { scroller.scrollTop = scroller.scrollHeight; setFresh(0); }, { kind: 'or-mini primary cr-feed-more' });
  more.hidden = true;
  const el = h('section', { class: 'cr-feed' }, h('div', { class: 'cr-feed-head' }, h('h3'), group, member), scroller, more);
  const nodes = new Map(); // item key -> { li, sig }
  let items = [];
  let mission = null;
  let fresh = 0;
  let filled = false;

  const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  function setFresh(n) {
    fresh = n;
    more.hidden = !n;
    setText(more.querySelector('span'), t(n === 1 ? 'or_crNewEntryOne' : 'or_crNewEntries', { n }));
  }
  scroller.addEventListener('scroll', () => { if (fresh && atEnd()) setFresh(0); });
  member.addEventListener('change', () => { prefs.member = member.value; paint(true); });
  group.addEventListener('change', () => { prefs.group = group.value; paint(true); });

  function paintFilters() {
    el.querySelector('h3').textContent = t('or_crActivity');
    member.setAttribute('aria-label', t('or_crFilterMember'));
    group.setAttribute('aria-label', t('or_crFilterType'));
    group.replaceChildren(option('', t('or_crWork'), !prefs.group),
      ...Object.keys(FEED_GROUPS).map((id) => option(id, t('or_crG_' + id), prefs.group === id)));
    // One choice per member, matching entries that name its workspace or its membership.
    const rows = mission?.members || [];
    const value = (r) => [r.ws, r.member && 'm:' + r.member].filter(Boolean).join(' ');
    if (document.activeElement !== member) {
      member.replaceChildren(option('', t('or_crEveryone'), !prefs.member),
        ...rows.map((r) => option(value(r), r.name, !!prefs.member && value(r).split(' ').some((v) => prefs.member.split(' ').includes(v)))));
    }
  }

  function faceFor(entry) {
    const ref = entry.type === 'approval' && entry.state !== 'requested' ? entry.by
      : entry.member || (entry.type === 'assigned' ? entry.by : entry.from) || entry.by;
    if (!ref || ref === 'human' || ref === 'server' || typeof ref !== 'object') return h('span', { class: 'cr-face is-s is-you', 'aria-hidden': 'true' });
    const row = mission?.members.find((r) => (ref.ws && r.ws === ref.ws) || (ref.member && r.member === ref.member));
    return portrait(row?.avatar || '', ref.name, { size: 's' });
  }

  function fill(item) {
    const e = item.entry;
    const s = sentence(item, words);
    const sig = JSON.stringify([s, item.started?.at, item.failed?.at, lang(), [...actorsOf(e)].length]);
    let node = nodes.get(item.key);
    if (node?.sig === sig) return node.li;
    if (!node) nodes.set(item.key, node = { li: h('li') });
    node.sig = sig;
    const open = node.li.querySelector('details')?.open;
    node.li.className = 'cr-entry' + (s.tone ? ' is-' + s.tone : '');
    node.li.dataset.type = e.type;
    const long = s.detail.length > 160 || s.detail.includes('\n');
    node.li.replaceChildren(
      faceFor(e),
      h('div', { class: 'cr-entry-body' },
        h('p', { class: 'cr-entry-text', text: s.text }),
        s.detail ? (long
          ? h('details', { open: open ? true : null }, h('summary', { text: s.detail.split('\n')[0].slice(0, 120) + '…' }), h('p', { text: s.detail }))
          : h('p', { class: 'cr-entry-detail', text: s.detail })) : null,
        e.type === 'reported' && e.stat ? h('p', { class: 'muted', text: t('or_crStat', { files: e.stat.files, insertions: e.stat.insertions, deletions: e.stat.deletions }) + (e.stat.uncommitted ? ' · ' + t('or_crUncommitted', { n: e.stat.uncommitted }) : '') }) : null,
        h('p', { class: 'cr-entry-meta muted' },
          h('time', { datetime: new Date(item.at).toISOString(), text: clock(item.at) }),
          e.type === 'message' ? mark(e.state, item.times[e.state] !== item.at ? item.times[e.state] : null) : null,
          item.started ? h('span', { text: t('or_crStartedAt', { time: clock(item.started.at) }) }) : null,
          item.failed ? h('span', { text: t('or_crFailedAt', { time: clock(item.failed.at) }) }) : null)));
    return node.li;
  }

  function paint(toEnd = false) {
    paintFilters();
    const stick = toEnd || !filled || atEnd();
    const shown = filterFeed(items, prefs);
    const wanted = shown.map(fill);
    let added = 0;
    wanted.forEach((li, i) => {
      if (list.children[i] === li) return;
      if (!li.isConnected) added++;
      list.insertBefore(li, list.children[i] || null);
    });
    while (list.children.length > wanted.length) list.lastElementChild.remove();
    empty.replaceChildren(...(shown.length ? [] : [stateBlock(t(items.length ? 'or_crNoneMatch' : 'or_crNoActivity'))]));
    if (stick) { scroller.scrollTop = scroller.scrollHeight; setFresh(0); }
    else if (added) setFresh(fresh + added);
    if (wanted.length) filled = true;
  }

  return {
    el,
    update(nextMission, nextItems, isTruncated) {
      mission = nextMission;
      items = nextItems;
      truncated.hidden = !isTruncated;
      setText(truncated, t('or_crTruncated'));
      paint();
    },
  };
}
