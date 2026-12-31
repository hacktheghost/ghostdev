// The top bar: navigation, search, offline and usage indicators, meters, inbox, panels.
import { $, h, icon, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { refreshAll } from '../core/live.js';
import { t } from '../i18n/index.js';
import { openMenu } from '../ui/menu.js';
import { keyLabel } from '../core/platform.js';
import { withMachine } from '../machines/index.js';
import * as wb from '../workbench/index.js';
import { partOf } from '../workspaces/scope.js';
import * as crewData from '../orch/crews/data.js';
import * as companyData from '../orch/company/data.js';
import * as panels from '../panels/host.js';
import { COMMANDS, applies } from '../app/commands.js';
import { openPalette } from '../palette/index.js';
import { schedule } from '../core/emitter.js';
import { partItems } from '../sidebar/index.js';
import { narrow } from '../terminal/keybar.js';
import { openSettings } from '../settings/surface.js';
import { renderDetails, renderStats, renderTrouble } from './status.js';
import { METERS, renderLimits, renderUsage, renderUsageDetails, usageHint } from './usage.js';

// Popovers open under the button that asked for them, kept inside the window.
export function anchorPopover(pop, button) {
  const box = button.getBoundingClientRect();
  const width = Math.min(pop.dataset.width ? Number(pop.dataset.width) : 320, window.innerWidth - 16);
  const left = Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8));
  pop.style.width = width + 'px';
  pop.style.left = left + 'px';
  pop.style.top = box.bottom + 4 + 'px';
}

function wirePopover(popId, buttons, onOpen) {
  const pop = $(popId);
  for (const button of buttons) button.addEventListener('click', () => anchorPopover(pop, button));
  pop.addEventListener('toggle', (e) => { if (e.newState === 'open') onOpen?.(); });
}

function showPopover(popId, anchor) {
  const pop = $(popId);
  anchorPopover(pop, anchor);
  pop.showPopover();
}

export function openInbox() {
  showPopover('inbox-pop', $('inbox-button'));
}
export function openStatus() {
  showPopover('status-pop', $('more-button').offsetParent ? $('more-button') : $('brand'));
}

// What folds first when the bar runs out of room, until the search field has its own:
// the host's meters and then this machine's into the trouble chip, the meters of the services
// into one button, the machine's name into its icon. Measured, not guessed from the width: how
// much there is depends on the services in use and on the language.
const FOLDS = ['fit-host', 'fit-stats', 'fit-limits', 'fit-label'];
const SEARCH_ROOM = 300;
function fitBar() {
  const bar = $('topbar');
  const fits = () => $('search-button').offsetWidth >= SEARCH_ROOM && bar.scrollWidth <= bar.clientWidth;
  bar.classList.remove(...FOLDS);
  renderTrouble();
  if (narrow.matches) return; // the phone's bar has its own arrangement (css/topbar.css)
  for (const fold of FOLDS) {
    if (fits()) return;
    bar.classList.add(fold);
    renderTrouble();
  }
}
export const refit = () => schedule(fitBar);

function moreMenu() {
  const ghost = COMMANDS.find((c) => c.id === 'ghost.open'); // its button steps aside when a screen is full
  const ws = wb.currentWorkspace();
  openMenu([
    ...(ws ? partItems(ws) : []),
    '-',
    { id: 'more-search', label: t('commandPalette'), icon: 'search', action: openPalette },
    store.data.stats?.files !== false && { id: 'more-files', label: t('files'), icon: 'folder', action: () => panels.toggle('files') },
    ghost && applies(ghost) && { id: 'more-ghost', label: t('ghost_name'), icon: 'ghost', action: ghost.run },
    { id: 'more-panel', label: t('rightPanel'), icon: 'panel', action: () => panels.toggle() },
    '-',
    { id: 'more-status', label: t('nodeStatus'), icon: 'info', action: openStatus },
    usageHint() && { id: 'more-limits', label: t('limitsTitle'), icon: 'gauge', hint: usageHint(), info: true, action: () => showPopover('limits-pop', $('more-button')) },
    '-',
    { id: 'more-settings', label: t('settings'), icon: 'settings', action: () => openSettings() },
  ], $('more-button'));
}

export function renderChrome() {
  const ws = wb.currentWorkspace();
  setText($('nav-title'), ws ? withMachine(ws.name, ws.id) : t('sessions'));
  document.body.classList.toggle('in-workspace', !!ws);
  const part = partOf(ws);
  const chip = $('nav-part');
  chip.hidden = !part;
  chip.disabled = !part?.open;
  if (part) {
    const say = t(ws.adopted ? 'scp_madeBy' : 'scp_partOf', { name: part.title });
    if (chip.dataset.icon !== part.icon) { chip.dataset.icon = part.icon; chip.replaceChildren(icon(part.icon), h('span')); }
    setText(chip.lastChild, part.name);
    setAttr(chip, 'title', say);
    setAttr(chip, 'aria-label', say);
  }
  const files = store.data.stats?.files !== false;
  $('files-toggle').hidden = !files;
  const open = panels.isOpen();
  setAttr($('files-toggle'), 'aria-expanded', String(open && panels.activeId() === 'files'));
  setAttr($('right-toggle'), 'aria-expanded', String(open));
  renderMode();
}

function renderMode() {
  const mode = wb.layoutMode();
  for (const button of $('mode-switch').children) {
    setAttr(button, 'aria-pressed', String(button.dataset.mode === mode));
    setAttr(button, 'title', `${t('win_' + button.dataset.mode)} (${keyLabel('Alt+Shift+W')})`);
  }
}

export function renderOnline() {
  $('offline').hidden = store.data.online;
  document.body.classList.toggle('stale', !store.data.online);
}

export function relabel() {
  renderStats();
  renderUsage();
  renderDetails();
  renderChrome();
  setText($('search-shortcut'), keyLabel('Mod+K'));
  refit();
}

export function init() {
  $('nav-part').addEventListener('click', () => partOf(wb.currentWorkspace())?.open?.());
  crewData.on('missions', () => schedule(renderChrome));
  companyData.on('companies', () => schedule(renderChrome));
  wirePopover('status-pop', [$('brand'), $('stats'), $('machine-trouble')], renderDetails);
  for (const [id, button] of METERS) wirePopover(button + '-pop', [$(button)], () => renderUsageDetails(id));
  wirePopover('limits-pop', [$('limits-button')], () => renderLimits($('limits-body')));
  wirePopover('inbox-pop', [$('inbox-button')]);
  $('settings-button').addEventListener('click', () => openSettings());
  $('search-button').addEventListener('click', openPalette);
  $('files-toggle').addEventListener('click', () => panels.toggle('files'));
  $('right-toggle').addEventListener('click', () => panels.toggle());
  $('more-button').addEventListener('click', moreMenu);
  for (const button of $('mode-switch').children) button.addEventListener('click', () => wb.setMode(button.dataset.mode));
  $('offline').addEventListener('click', () => refreshAll());
  store.on('stats', () => { renderStats(); renderChrome(); refit(); });
  store.on('usage', () => { renderUsage(); refit(); });
  store.on('online', () => { renderOnline(); refit(); });
  window.addEventListener('resize', refit);
  narrow.addEventListener('change', refit);
  store.on('workspaces', renderChrome);
  wb.onWorkbench('select', renderChrome);
  wb.onWorkbench('mode', renderChrome);
  relabel();
  renderOnline();
}
