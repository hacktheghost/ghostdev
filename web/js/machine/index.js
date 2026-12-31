// The resource guard in the interface: its level in the top bar, the Machine panel, "start
// anyway" on what the server refuses for lack of room, its notices and its settings.
import { $, h, setAttr, setClass, setText } from '../core/dom.js';
import { isOwner } from '../core/role.js';
import { setRefused } from '../core/api.js';
import * as store from '../core/store.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import { COMMANDS } from '../app/commands.js';
import { askDialog } from '../ui/dialog.js';
import { failTexts } from '../ui/toast.js';
import { noticeOpeners, noticeTexts, renderInbox } from '../topbar/inbox.js';
import { refit } from '../topbar/index.js';
import { openView, whenFull } from '../insight/ui.js';
import strings from './strings.js';
import * as data from './data.js';
import { chipOf, doingKey, mayForce, noticeOf, reasonsText, refusalText } from './model.js';
import { machineView } from './view.js';
import { initSettings } from './settings.js';

addStrings(strings);
const x = { t, has, when: whenFull };
const supported = () => isOwner() && !!data.data.summary;

export function openMachine() {
  for (const pop of document.querySelectorAll('.pop:popover-open')) pop.hidePopover();
  openView({ key: 'machine:main', title: () => t('ma_title'), icon: 'gauge', build: (root) => machineView(root) });
}

let chip = null, note = null;
function renderChip() {
  const s = data.data.summary, shown = isOwner() ? chipOf(s) : null;
  const was = chip.hidden + chip.textContent;
  chip.hidden = !shown;
  if (shown) {
    const word = t('ma_l_' + shown.level);
    chip.replaceChildren(...[h('span', { class: 'ma-dot' }), h('span', { text: word }), shown.frozen ? h('span', { class: 'ma-chip-more', text: t('ma_frozenN', { n: shown.frozen }) }) : null].filter(Boolean));
    setClass(chip, 'machine-guard is-' + shown.level);
    const said = [t('ma_title') + ': ' + word, reasonsText(s.reasons, x), t(doingKey(s))].filter(Boolean).join('. ');
    setAttr(chip, 'aria-label', said);
    setAttr(chip, 'title', said);
  }
  if (was !== chip.hidden + chip.textContent) refit();
  renderNote();
}
// In the popover of the meters: the level in words, and the way to the panel.
function renderNote() {
  const s = data.data.summary;
  note.hidden = !supported();
  if (note.hidden) return;
  note.replaceChildren(
    h('div', { class: 'ma-say is-' + (s.mode === 'off' ? 'normal' : s.level) }, s.mode !== 'off' && s.level !== 'normal' ? h('strong', { text: t('ma_l_' + s.level) + (s.reasons.length ? ': ' + reasonsText(s.reasons, x) : '') }) : null, h('span', { text: t(doingKey(s)) })),
    h('button', { type: 'button', class: 'btn', text: t('ma_open'), onclick: openMachine }));
}

// Any action the machine has no room for: why, and whether to start it all the same.
const asking = new Set();
async function startAnyway(err) {
  if (!mayForce(err) || asking.size) return false;
  asking.add(err);
  try { return !!(await askDialog({ title: t('ma_anywayTitle'), body: refusalText(err, x) + ' ' + t('ma_anywayNote'), okLabel: t('ma_anyway') })); } finally { asking.delete(err); }
}

export function init() {
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/machine.css?v=3.0.0' }));
  chip = h('button', { type: 'button', id: 'machine-guard', class: 'machine-guard', hidden: true, onclick: openMachine });
  $('machine-trouble').after(chip);
  note = h('div', { id: 'machine-note', class: 'ma-note', hidden: true });
  $('status-body').before(note);
  data.on('summary', renderChip);
  onLang(renderChip);
  COMMANDS.push({ id: 'machine.open', title: () => t('ma_open'), icon: 'gauge', run: openMachine, when: supported });
  noticeTexts.unshift((n) => noticeOf(n, x));
  noticeOpeners.push((n) => { if (!/^machine\./.test(n.code || '') || !supported()) return false; openMachine(); return true; });
  failTexts.unshift((e) => refusalText(e, x));
  setRefused(startAnyway);
  initSettings(supported);
  data.start();
  renderInbox();
  store.on('stats', renderNote);
}
