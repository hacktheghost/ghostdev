// The first sections of the settings (their markup is in index.html) and what their controls do:
// general, appearance, terminal, notifications (push in push.js), accounts, limits, files,
// security, shortcuts and about. The dialog around them is surface.js.
import { $, h } from '../core/dom.js';
import { settings, saveSetting } from '../core/settings.js';
import { lang, setLang, t } from '../i18n/index.js';
import { keybarVisible, updateKeybar } from '../terminal/keybar.js';
import { audioContext, beep, notificationsSupported } from '../app/attention.js';
import { openAgents } from './agents.js';
import { initSoftware, onSoftware } from './software-state.js';
import { updatesOf } from './software-model.js';
import { openKeyEditor } from './keys.js';
import { hapticsOn, hapticsSupported, tick } from '../core/haptics.js';
import { openAccounts } from './accounts.js';
import { initProviders } from './providers.js';
import { initPush, syncPush } from './push.js';
import { initRelay } from './relay.js';
import { initRoots } from './roots.js';
import { initAbout } from './about.js';
import { initMachines } from '../machines/dialog.js';
import { actionRow, addToSection, initSurface, leaveSettings, registerSection } from './surface.js';
import { renderLimits } from '../topbar/usage.js';
import { settingsWhole } from '../panels/index.js';
import * as store from '../core/store.js';
import { BACKGROUNDS, contrastForced, currentBackground, dimming, glassState, reducedByDefault, translucency } from '../core/background.js';
import { effectiveFxLevel } from '../fx/index.js';
import { IS_MAC } from '../core/platform.js';

const DEFAULT_FONT = 14; // what config/ghostdev-ttyd starts terminals with
let shortcuts = () => [];

function backgroundOption({ id, name }) {
  return h('label', { class: 'bg-option' },
    h('input', { type: 'radio', name: 'background', value: id }),
    h('span', { class: 'bg-thumb' }, id === 'none' ? null : h('img', { src: `assets/backgrounds/thumbs/${id}.webp`, alt: '', loading: 'lazy', width: '192', height: '120' })),
    h('span', { class: 'bg-name', 'data-name': name }));
}

function syncBackgrounds() {
  const box = $('set-bg');
  if (!box.childElementCount) box.append(...BACKGROUNDS.map(backgroundOption));
  const current = currentBackground();
  for (const input of box.querySelectorAll('input')) input.checked = input.value === current.id;
  for (const label of box.querySelectorAll('.bg-name')) label.textContent = t(label.dataset.name);
  $('bg-credit').textContent = current.credit ? t('bgCredit', { credit: current.credit }) : '';
}

const percent = (value) => new Intl.NumberFormat(lang(), { style: 'percent' }).format(value / 100);

// The translucency and dimming controls, and the one thing worth telling about them.
function syncGlass() {
  const none = currentBackground().id === 'none';
  for (const [input, out, value] of [['set-translucency', 'out-translucency', translucency()], ['set-dim', 'out-dim', dimming()]]) {
    $(input).value = String(value);
    $(input).disabled = none || contrastForced();
    $(input).setAttribute('aria-valuetext', percent(value));
    $(out).textContent = percent(value);
  }
  const note = none ? 'bgNeedsPicture' : contrastForced() ? 'bgContrast' : glassState().guarded ? 'bgGuard' : reducedByDefault() ? 'bgReduced' : 'bgTerminalsFrom';
  $('glass-note').textContent = t(note);
  $('glass-reset').disabled = settings.translucency === null && !settings.backgroundDim;
}

export function syncSettings() {
  syncBackgrounds();
  syncGlass();
  $('set-lang').value = lang();
  $('set-font').value = String(settings.fontSize || DEFAULT_FONT);
  $('set-layout').value = settings.layoutDefault || 'auto';
  $('set-fx').value = effectiveFxLevel();
  $('set-notif').checked = settings.notifications && notificationsSupported() && Notification.permission === 'granted';
  $('set-notif').disabled = !notificationsSupported();
  const note = !notificationsSupported() ? 'notifUnsupported' : Notification.permission === 'denied' ? 'notifDenied' : '';
  $('notif-note').hidden = !note;
  $('notif-note').textContent = note ? t(note) : '';
  $('set-sound').checked = settings.sound;
  $('set-notif-finished').checked = !!settings.notifyFinished;
  syncPush();
  $('set-keybar').checked = keybarVisible();
  $('set-keys').hidden = !keybarVisible();
  $('set-haptics').checked = hapticsOn();
  $('set-haptics').closest('label').hidden = !hapticsSupported() || !keybarVisible();
  $('set-hidden').checked = settings.showHidden;
  $('set-ctrlk').checked = settings.passCtrlK;
  // On a Mac Ctrl+K always reaches the terminal: the palette is on Command.
  $('set-ctrlk').closest('label').hidden = IS_MAC;
  $('shortcut-list').replaceChildren(...shortcuts().flatMap(([keys, label]) => [h('dt', {}, h('kbd', { text: keys })), h('dd', { text: label })]));
}

export function init({ shortcutList, onFontSize }) {
  shortcuts = shortcutList;
  const supported = () => store.data.supported;
  registerSection({ id: 'general', title: 'set_general', icon: 'settings', order: 10 });
  registerSection({ id: 'appearance', title: 'set_appearance', icon: 'palette', order: 20 });
  registerSection({ id: 'terminal', title: 'set_terminal', icon: 'terminal', order: 30 });
  registerSection({ id: 'notifications', title: 'set_notifications', icon: 'bell', order: 40 });
  registerSection({ id: 'agents', title: 'set_agents', icon: 'agent', order: 50, when: supported });
  initProviders(supported);
  registerSection({ id: 'limits', title: 'set_limits', icon: 'gauge', order: 60, when: supported,
    build: (body) => body.append(h('div', { id: 'set-limits', 'data-names': 'Claude Codex Antigravity Qwen Code' })), shown: () => renderLimits($('set-limits')) });
  registerSection({ id: 'remote', title: 'set_remote', icon: 'desktop', order: 90 });
  registerSection({ id: 'files', title: 'set_files', icon: 'folder', order: 100 });
  registerSection({ id: 'security', title: 'set_security', icon: 'shield', order: 110 });
  registerSection({ id: 'shortcuts', title: 'shortcuts', icon: 'keyboard', order: 120 });
  registerSection({ id: 'about', title: 'set_about', icon: 'info', order: 130 });
  addToSection('agents',
    actionRow({ id: 'set-accounts', title: 'acc_manage', hint: 'set_accountsHint', open: openAccounts }),
    actionRow({ id: 'set-agents', title: 'set_installed', hint: 'set_installedHint', open: openAgents }));
  // How many updates wait, on the section and on the row that leads to them.
  // The section has room for the number only.
  const badges = [$('settings-tab-agents').querySelector('.set-tab-go'), $('set-agents')].map((before) => {
    const badge = h('span', { class: 'chip agent-newer set-updates', hidden: true });
    before.before(badge);
    return badge;
  });
  onSoftware((state) => {
    const { length: count } = updatesOf(state);
    const said = count ? t(count === 1 ? 'sw_count1' : 'sw_count', { count }) : '';
    for (const badge of badges) badge.hidden = !count;
    badges[0].textContent = count || '';
    badges[0].title = said;
    badges[0].setAttribute('aria-label', said);
    badges[1].textContent = said;
  });
  initSoftware();
  initSurface({ onOpen: syncSettings, loading: settingsWhole });
  store.on('usage', () => { if ($('set-limits').offsetParent) renderLimits($('set-limits')); });
  $('set-lang').addEventListener('change', (e) => setLang(e.target.value));
  $('set-font').addEventListener('change', (e) => { saveSetting('fontSize', Number(e.target.value)); onFontSize(); });
  $('set-notif').addEventListener('change', async (e) => {
    if (e.target.checked && Notification.permission !== 'granted') await Notification.requestPermission();
    saveSetting('notifications', e.target.checked && Notification.permission === 'granted');
    syncSettings();
  });
  $('set-sound').addEventListener('change', (e) => {
    saveSetting('sound', e.target.checked);
    if (e.target.checked) { audioContext(); setTimeout(beep, 50); }
  });
  $('set-notif-finished').addEventListener('change', (e) => saveSetting('notifyFinished', e.target.checked));
  $('set-keybar').addEventListener('change', (e) => { saveSetting('keybar', e.target.checked); updateKeybar(); syncSettings(); });
  $('set-keys').addEventListener('click', () => { leaveSettings(openKeyEditor); });
  $('set-haptics').addEventListener('change', (e) => { saveSetting('haptics', e.target.checked); tick(20); });
  $('set-hidden').addEventListener('change', (e) => saveSetting('showHidden', e.target.checked));
  $('set-ctrlk').addEventListener('change', (e) => saveSetting('passCtrlK', e.target.checked));
  $('set-layout').addEventListener('change', (e) => saveSetting('layoutDefault', e.target.value));
  $('set-fx').addEventListener('change', (e) => saveSetting('fxLevel', e.target.value));
  $('set-bg').addEventListener('change', (e) => { saveSetting('background', e.target.value); syncBackgrounds(); syncGlass(); });
  // Applied while the slider moves; terminals need no reconnect.
  $('set-translucency').addEventListener('input', (e) => { saveSetting('translucency', Number(e.target.value)); syncGlass(); });
  $('set-dim').addEventListener('input', (e) => { saveSetting('backgroundDim', Number(e.target.value)); syncGlass(); });
  $('glass-reset').addEventListener('click', () => {
    saveSetting('translucency', null);
    saveSetting('backgroundDim', 0);
    syncGlass();
  });
  initPush($('set-notif-finished').closest('label'));
  initRelay();
  initMachines();
  initRoots();
  initAbout();
}
