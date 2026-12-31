// Updates of the desktop application: a chip in the top bar with its popover, and the part of
// Settings, About. The server looks for a newer version, fetches and checks it
// (server/modules/desktop.js); installing is the application's, asked through the bridge
// (window.ghostdevShell.installUpdate). Nothing is installed without the user's word, and what
// is running is said before. Only in the application's own window: another browser sees in About
// how the copy it is looking at is updated, and no more.
import { $, h, setText } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { openExternal } from '../core/external.js';
import { ago, bytes } from '../core/format.js';
import { subscribe } from '../core/live.js';
import { isOwner } from '../core/role.js';
import { allSessions, sessionStatus } from '../core/store.js';
import { lang, onLang, t } from '../i18n/index.js';
import { anchorPopover, refit } from '../topbar/index.js';
import { leaveSettings, onShown } from '../settings/surface.js';
import { anyDialogOpen, askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { cause, fixedText, how, notice, question, replacesItself } from './update-model.js';

let state = null;
let installing = false;
let later = null; // the version put off until the application starts again: its chip is quiet

const notesOf = (notes) => notes?.[lang()] || notes?.en || '';

// ---- the chip and its popover ----

function render() {
  const shown = notice(state);
  const chip = $('update-chip');
  if (chip.hidden === !!shown) { chip.hidden = !shown; refit(); }
  if (shown) {
    const { update, news } = state;
    const done = shown.kind === 'done';
    for (const el of [$('update-chip-text'), $('update-title')]) setText(el, t(shown.chip));
    chip.setAttribute('aria-label', `${t(shown.chip)}: ${shown.version}`);
    chip.title = `ghostdev ${shown.version}`;
    chip.classList.toggle('is-quiet', shown.kind === 'downloading' || (later === shown.version && shown.kind !== 'failed'));
    chip.classList.toggle('is-failed', shown.kind === 'failed');
    setText($('update-versions'), done ? t('upd_from', { from: news.from, version: news.version }) : t('upd_versions', { version: shown.version, current: state.current }));
    setText($('update-notes'), notesOf((done ? news : update).notes));
    $('update-notes').hidden = !$('update-notes').textContent;
    setText($('update-why'), installing ? t('upd_starting') : shown.why ? t(shown.why) : '');
    $('update-why').hidden = !$('update-why').textContent;
    const detail = shown.kind === 'failed' ? update.failure.detail : '';
    setText($('update-detail'), detail || '');
    $('update-detail').hidden = !detail;

    const progress = !done && update.progress;
    $('update-progress').hidden = !progress;
    if (progress) {
      const bar = $('update-bar');
      if (progress.total) { bar.max = progress.total; bar.value = progress.got; } else bar.removeAttribute('value');
      setText($('update-got'), progress.total ? t('upd_progress', { got: bytes(progress.got), total: bytes(progress.total) }) : bytes(progress.got));
    }

    const act = { restart: 'upd_restart', download: 'upd_download', retry: 'upd_retry' }[shown.act];
    $('update-act').hidden = !act;
    $('update-act').disabled = installing;
    if (act) setText($('update-act'), t(act));
    $('update-link').hidden = !shown.link;
    $('update-link').classList.toggle('primary', !act);
    if (shown.link) setText($('update-link'), t(shown.link.text));
    $('update-news').hidden = done || !shown.news;
    setText($('update-later'), t(done || shown.kind === 'downloading' ? 'upd_close' : 'upd_later'));
    $('update-skip').hidden = !shown.skip;
    if (shown.skip) setText($('update-skip'), t(shown.skip));
    $('update-quit-row').hidden = !shown.onQuit;
    $('update-quit').checked = state.auto.onQuit;
  } else $('update-pop').hidePopover();
  renderSettings();
}

function openPop() {
  const pop = $('update-pop');
  if ($('update-chip').hidden || pop.matches(':popover-open')) return;
  anchorPopover(pop, $('update-chip'));
  pop.showPopover();
}

function take(next) {
  if (!next?.desktop || (state && next.rev < state.rev)) return; // an answer that was overtaken by an event
  const before = notice(state), first = !state;
  state = next;
  render();
  const now = notice(state);
  // Said once, in a corner, when it happens while somebody is working; at a start the chip is enough.
  if (!first && now?.kind === 'ready' && before?.kind !== 'ready') toast(t('upd_readyToast', { version: now.version }), 'info', { action: t('upd_see'), onAction: openPop });
  // The first start of a new version, or the one after an installation that failed.
  if (first && (now?.kind === 'done' || (now?.kind === 'failed' && state.update.failure.code === 'desktopUpdate.notInstalled')) && !anyDialogOpen()) openPop();
}
const ask = (path, body) => post(path, body).then(take, fail);
const set = (body) => ask('desktop/update', body);
const reload = () => get('desktop/update').then(take, fail);

// ---- installing ----

// The parts of the page that would lose something say so to this event, as when a tab is closed.
const unsaved = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

async function restart() {
  const { update } = state;
  $('update-pop').hidePopover();
  if (unsaved()) { toast(t('upd_unsaved'), 'error'); return; }
  const asked = question(update, allSessions().map(sessionStatus));
  if (asked && !await askDialog({ title: t('upd_ask', { version: update.version }), body: [t('upd_askWindow'), t(asked.key, asked.params), asked.busy ? t('upd_askBusy', { busy: asked.busy }) : ''].join(' ').trim(), okLabel: t('upd_restart'), danger: asked.danger })) return;
  installing = true;
  render();
  openPop();
  // On success the window leaves this page while this waits.
  try { await window.ghostdevShell.installUpdate(update.version); } catch (e) {
    installing = false;
    toast(t(cause(String(e?.message || e))), 'error');
    await reload();
  }
}

function act() {
  const shown = notice(state);
  if (shown?.act === 'restart') restart();
  else if (shown?.act) ask('desktop/update/download', {});
}

// ---- Settings, About ----

function said() {
  if (state.checking) return t('upd_checking');
  if (state.error) return t(cause(state.error.code));
  const { update } = state;
  if (update) return t(update.skipped ? 'upd_newerSkipped' : update.status === 'ready' ? 'upd_newerReady' : 'upd_newer', { version: update.version });
  return state.checkedAt ? t('upd_newest', { when: ago(state.checkedAt) }) : t('upd_never');
}

function renderSettings() {
  const self = replacesItself(state.package), on = state.enabled;
  setText($('set-updates-version'), `${t('upd_app')} ${state.current}`);
  setText($('set-updates-how'), t(how(state.package)));
  $('set-updates-how').hidden = self && !!state.fixed; // not true then
  $('set-updates').checked = on;
  $('set-updates').disabled = !!state.fixed;
  $('set-updates-fixed').hidden = !state.fixed;
  if (state.fixed) setText($('set-updates-fixed'), t(fixedText(state.fixed)));
  for (const id of ['set-updates-auto', 'set-updates-quit']) $(id).closest('label').hidden = !on || !self;
  $('set-updates-auto').checked = state.auto.download;
  $('set-updates-quit').checked = state.auto.onQuit;
  $('set-updates-channel').closest('label').hidden = !on;
  $('set-updates-channel').value = state.channel;
  $('set-updates-row').hidden = !on;
  $('set-updates-check').disabled = state.checking;
  $('set-updates-show').hidden = !state.update;
  setText($('set-updates-said'), said());
}

const text = (tag, key, props = {}) => h(tag, { ...props, 'data-i18n': key, text: t(key) });
const label = (title, hint) => h('span', {}, text('span', title), text('small', hint));
const group = (...rows) => $('about-head').after(h('fieldset', { class: 'set-group', id: 'set-updates-group' }, ...rows));

function buildSettings() {
  const toggle = (id, title, hint, name) => h('label', { class: 'field check' }, label(title, hint), h('input', { type: 'checkbox', id, onchange: (e) => set({ [name]: e.target.checked }) }));
  group(h('legend', { class: 'field-label', id: 'set-updates-version' }),
    h('p', { class: 'field-hint', id: 'set-updates-how' }),
    toggle('set-updates', 'upd_switch', 'upd_switchHint', 'enabled'),
    h('p', { class: 'note', id: 'set-updates-fixed', hidden: true }),
    toggle('set-updates-auto', 'upd_auto', 'upd_autoHint', 'download'),
    toggle('set-updates-quit', 'upd_quit', 'upd_quitHint', 'onQuit'),
    h('label', { class: 'field' }, label('upd_channel', 'upd_channelHint'),
      h('select', { id: 'set-updates-channel', onchange: (e) => set({ channel: e.target.value }) }, text('option', 'upd_stable', { value: 'stable' }), text('option', 'upd_preview', { value: 'preview' }))),
    h('div', { class: 'field set-action', id: 'set-updates-row' },
      h('span', { id: 'set-updates-said', role: 'status' }),
      h('span', { class: 'update-actions' },
        // A version that was skipped is offered again.
        text('button', 'upd_show', { type: 'button', class: 'btn', id: 'set-updates-show', onclick: async () => { if (state.update.skipped) await set({ skip: null }); leaveSettings(openPop); } }),
        text('button', 'upd_check', { type: 'button', class: 'btn', id: 'set-updates-check', onclick: () => ask('desktop/update/check', {}) }))));
  onShown('about', renderSettings);
}

export async function initUpdate() {
  if (!isOwner()) return;
  const first = await get('desktop/update', null, { timeout: 8000 }).catch(() => null);
  if (!first) return;
  if (!first.desktop || !window.ghostdevShell?.installUpdate) {
    group(text('p', first.desktop ? 'upd_howElsewhere' : 'upd_howServer', { class: 'field-hint', id: 'set-updates-how' }));
    return;
  }
  buildSettings();
  $('update-chip').addEventListener('click', () => anchorPopover($('update-pop'), $('update-chip')));
  $('update-act').addEventListener('click', act);
  $('update-link').addEventListener('click', () => { openExternal(notice(state).link.url); $('update-pop').hidePopover(); });
  $('update-news').addEventListener('click', () => openExternal(state.update.page));
  $('update-later').addEventListener('click', () => { if (state.update) later = state.update.version; $('update-pop').hidePopover(); render(); });
  $('update-skip').addEventListener('click', () => set({ skip: state.update.version }));
  $('update-quit').addEventListener('change', (e) => set({ onQuit: e.target.checked }));
  // Read once, however it was closed.
  $('update-pop').addEventListener('toggle', (e) => { if (e.newState === 'closed' && notice(state)?.kind === 'done') set({ news: false }); });
  subscribe('desktop-update', take);
  onLang(render);
  take(first);
}
