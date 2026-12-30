// The top bar: navigation, search, offline and usage indicators, meters, inbox, panels.
import { $, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { refreshAll } from '../core/live.js';
import { t } from '../i18n/index.js';
import { openMenu } from '../ui/menu.js';
import { keyLabel } from '../core/platform.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { openPalette } from '../palette/index.js';
import { renderDetails, renderStats } from './status.js';
import { hasAntigravityUsage, hasClaudeUsage, renderAntigravityUsageDetails, renderUsage, renderUsageDetails, usageHint } from './usage.js';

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

export function openSettings() {
  showPopover('settings-pop', $('settings-button').offsetParent ? $('settings-button') : $('more-button'));
}
export function openInbox() {
  showPopover('inbox-pop', $('inbox-button'));
}
export function openStatus() {
  showPopover('status-pop', $('more-button').offsetParent ? $('more-button') : $('brand'));
}

function moreMenu() {
  const usage = store.data.usage;
  openMenu([
    { label: t('commandPalette'), icon: 'search', action: openPalette },
    store.data.stats?.files !== false && { label: t('files'), icon: 'folder', action: () => panels.toggle('files') },
    { label: t('rightPanel'), icon: 'panel', action: () => panels.toggle() },
    '-',
    { label: t('nodeStatus'), icon: 'info', action: openStatus },
    hasClaudeUsage(usage) && { label: t('usageTitle'), icon: 'gauge', hint: usageHint(usage), info: true, action: () => showPopover('usage-pop', $('more-button')) },
    hasAntigravityUsage(usage) && { label: t('usageAntigravityTitle'), icon: 'gauge', hint: usageHint(usage.antigravity.gemini), info: true, action: () => showPopover('usage-antigravity-pop', $('more-button')) },
    { label: t('settings'), icon: 'settings', action: openSettings },
  ], $('more-button'));
}

export function renderChrome() {
  const ws = wb.currentWorkspace();
  setText($('nav-title'), ws ? ws.name : t('sessions'));
  document.body.classList.toggle('in-workspace', !!ws);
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
}

export function init() {
  wirePopover('status-pop', [$('brand'), $('stats')], renderDetails);
  wirePopover('usage-pop', [$('usage')], renderUsageDetails);
  wirePopover('usage-antigravity-pop', [$('usage-antigravity')], renderAntigravityUsageDetails);
  wirePopover('inbox-pop', [$('inbox-button')]);
  wirePopover('settings-pop', [$('settings-button')]);
  $('search-button').addEventListener('click', openPalette);
  $('files-toggle').addEventListener('click', () => panels.toggle('files'));
  $('right-toggle').addEventListener('click', () => panels.toggle());
  $('more-button').addEventListener('click', moreMenu);
  for (const button of $('mode-switch').children) button.addEventListener('click', () => wb.setMode(button.dataset.mode));
  $('offline').addEventListener('click', () => refreshAll());
  store.on('stats', () => { renderStats(); renderChrome(); });
  store.on('usage', renderUsage);
  store.on('online', renderOnline);
  store.on('workspaces', renderChrome);
  wb.onWorkbench('select', renderChrome);
  wb.onWorkbench('mode', renderChrome);
  relabel();
  renderOnline();
}
