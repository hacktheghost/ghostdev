// Ghost, the assistant: a floating mascot that is always on screen and the panel it opens. The
// panel is the chat view's own parts (web/js/chat: store, thread, dock, composer) bound to
// Ghost's session, with what waits for the user, what Ghost asks to be allowed to do, quick
// questions and voice around them. See docs/assistant.md.
import { $, h, icon, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import { t, addStrings, onLang } from '../i18n/index.js';
import * as store from '../core/store.js';
import { activity, sessionStatus } from '../core/status.js';
import { settings, saveSetting, onSetting } from '../core/settings.js';
import { schedule } from '../core/emitter.js';
import { keyLabel } from '../core/platform.js';
import { COMMANDS } from '../app/commands.js';
import { openMenu } from '../ui/menu.js';
import { askDialog } from '../ui/dialog.js';
import { fail, failTexts, toast } from '../ui/toast.js';
import { narrow, coarsePointer } from '../terminal/keybar.js';
import { openSettings, registerSection } from '../settings/surface.js';
import { noticeTexts } from '../topbar/inbox.js';
import { sessionLabel } from '../sessions/labels.js';
import { openPeek } from '../sessions/peek.js';
import * as wb from '../workbench/index.js';
import { createChatStore } from '../chat/store.js';
import { createThread } from '../chat/thread.js';
import { createDock } from '../chat/cards.js';
import { createComposer, sendAll } from '../chat/composer.js';
import { messageSend } from '../chat/keys.js';
import { hasChat } from '../chat/model.js';
import { modelPicker } from '../agents/index.js';
import { can as agentCan } from '../agents/model.js';
import { dropZone, give } from '../drop/index.js';
import { cardList } from '../drop/requests.js';
import chatStrings from '../chat/i18n.js';
import strings from './i18n.js';
import { createMascot } from './mascot.js';
import { createListener, createSpeaker, support } from './voice.js';
import * as data from './data.js';
import { controlsIn } from './avoid.js';
import {
  QUICK_ACTIONS, UNDO_MS, badgeText, defaultRest, finalAnswer, mascotState, needsYou, newestReply, freeSpot, placeFab, pressKind, restFromDrop,
  speakable, statusLine,
} from './model.js';

const FAB = 60;          // the button's box, in px
const FAB_SMALL = 44;    // where there is no room for it
const MARGIN = 12;
const READY_WAIT_MS = 25000; // how long a first message waits for a starting agent
const SPRITE = {
  speaker: ['M4 9.5h3.5L12 6v12l-4.5-3.5H4z', 'M15.5 9a4 4 0 0 1 0 6', 'M18 6.5a7.5 7.5 0 0 1 0 11'],
  'speaker-off': ['M4 9.5h3.5L12 6v12l-4.5-3.5H4z', 'M16 9.5l5 5m0-5l-5 5'],
  mic: ['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z', 'M5.5 11.5a6.5 6.5 0 0 0 13 0', 'M12 18v3'],
};

const ghostStatus = () => data.ghost.status;
const prefs = {
  get voiceMode() { return settings.ghostVoiceMode === 'review' ? 'review' : 'send'; },
  get speak() { return settings.ghostSpeak === true; },
  get level() { return settings.ghostLevel !== false; },
  get rest() { return settings.ghostRest && typeof settings.ghostRest === 'object' ? settings.ghostRest : null; },
};

let fab, fabMascot, badge, panel, parts, voiceBox;
let chat = null;          // the chat parts bound to Ghost's session
let listener = null;
let speaker = null;
let open = false;
let repliedAt = 0;        // when the newest piece of a reply arrived
let replyTimer = null;
let voiceUi = { phase: 'off', text: '', timer: null, held: false };
let outbox = [];          // what the user said before Ghost was ready for it
let pumping = false;
let draft = '';           // text waiting for a message box that is not built yet
let lastState = '';
let sentAt = 0;           // when the user last sent something from here

// ---- small things ----------------------------------------------------------

function sprite(name) {
  const host = $('i-blank')?.parentNode;
  if (host && !$('i-' + name)) {
    const NS = 'http://www.w3.org/2000/svg';
    const symbol = document.createElementNS(NS, 'symbol');
    symbol.id = 'i-' + name;
    symbol.setAttribute('viewBox', '0 0 24 24');
    for (const d of SPRITE[name]) { const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); symbol.append(path); }
    host.append(symbol);
  }
  return name;
}

const ownSession = () => ghostStatus().session;
const ownInfo = () => (ownSession() ? store.session(ownSession()) : null);
const ownState = () => (ownInfo() ? sessionStatus(ownInfo()) : null);
const agentName = () => store.agentName(ghostStatus().agentUsed || ghostStatus().agent) || t('agent');
const waitingNow = () => needsYou(store.allSessions().filter((s) => s.workspaceId === ghostStatus().workspaceId || !s.workspaceId || store.workspace(s.workspaceId)?.status !== 'archived'), ghostStatus().confirmations);

function currentState() {
  const s = ghostStatus();
  return mascotState({
    online: store.data.online, phase: s.state, failed: !!s.error && s.state !== 'running' && s.state !== 'disabled' && s.opened,
    listening: !!listener?.listening, reading: !!speaker?.speaking, sessionState: ownState(), repliedAt, waiting: waitingNow().count,
  });
}

// ---- the floating button ---------------------------------------------------

const restHere = () => defaultRest(narrow.matches || coarsePointer.matches, coarsePointer.matches && window.innerHeight <= 500 && window.innerWidth >= 600);
function bottomReserve() {
  const keybar = $('keybar');
  return keybar && !keybar.hidden ? keybar.offsetHeight : 0;
}
function place({ animate = false } = {}) {
  if (!fab) return;
  const box = document.body.getBoundingClientRect();
  const top = $('topbar')?.offsetHeight || 0;
  const rest = prefs.rest || restHere();
  const screen = { width: box.width, height: box.height, top, bottom: bottomReserve() };
  const at = clearOf(rest, screen, box);
  fab.classList.toggle('is-tucked', !at);
  if (at) {
    fab.classList.toggle('is-settling', animate);
    fab.classList.toggle('is-small', at.size === FAB_SMALL);
    fab.dataset.side = at.left + at.size / 2 < box.width / 2 ? 'left' : 'right';
    fab.style.left = at.left + 'px';
    fab.style.top = at.top + 'px';
  }
  spot = at;
  placeVoice();
}

// Where the button goes: its rest position, unless a control is there. Then it stays where it is
// if that is free, or goes to the nearest free place along an edge of the window or of the middle
// column; smaller if it does not fit; and out of the way when all of it is taken (null).
let spot = null; // { left, top, size }
function clearOf(rest, screen, box) {
  const middle = $('center')?.getBoundingClientRect();
  for (const size of [FAB, FAB_SMALL]) {
    const home = placeFab(rest, { ...screen, size });
    const minTop = screen.top + MARGIN;
    const maxTop = Math.max(minTop, screen.height - screen.bottom - size - MARGIN);
    const lefts = [MARGIN, screen.width - size - MARGIN];
    if (middle?.width > 3 * size) lefts.push(middle.left - box.left + MARGIN, middle.right - box.left - size - MARGIN);
    const inside = [...new Set(lefts.map(Math.round))].filter((left) => left >= 0 && left + size <= screen.width);
    const rects = controlsIn(inside.map((left) => ({ left: left + box.left - MARGIN, right: left + box.left + size + MARGIN })))
      .map((r) => ({ left: r.left - box.left, right: r.right - box.left, top: r.top - box.top, bottom: r.bottom - box.top }));
    const on = { lefts: inside, size, minTop, maxTop };
    const found = freeSpot(home, rects, on);
    if (!found) continue;
    const same = (a) => a.left === Math.round(home.left) && a.top === home.top;
    const stay = spot?.size === size && !same(found) && inside.includes(spot.left) && freeSpot(spot, rects, { ...on, lefts: [spot.left] });
    return { ...(stay && stay.top === spot.top ? stay : found), size };
  }
  return null;
}

// The page changed under the button: look again, at most every LOOK_MS and never while it is held.
const LOOK_MS = 120;
let looking = null;
function look() {
  looking ??= setTimeout(() => {
    looking = null;
    if (!fab || fab.hidden || open || document.hidden || fab.matches('.is-dragging') || listener?.listening) return;
    place({ animate: true });
  }, LOOK_MS);
}

function buildFab() {
  fabMascot = createMascot();
  badge = h('span', { class: 'gh-badge', hidden: true });
  fab = h('button', { type: 'button', id: 'ghost-fab', class: 'gh-fab', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, fabMascot.el, badge);
  let press = null; // { id, x, y, at, moved, timer, mode: null | 'hold' | 'drag', dx, dy }

  const moved = (e) => Math.hypot(e.clientX - press.x, e.clientY - press.y);
  fab.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const rect = fab.getBoundingClientRect();
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now(), far: 0, mode: null, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    try { fab.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    speaker?.stop();
    press.timer = setTimeout(() => {
      if (!press || press.mode || press.far > 8) return;
      // Held still: push-to-talk, where the browser can listen.
      if (!canListen()) return;
      press.mode = 'hold';
      startListening({ held: true });
    }, 320);
  });
  fab.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    press.far = Math.max(press.far, moved(e));
    if (press.mode === 'hold') return;
    if (press.mode !== 'drag' && press.far > 8) { press.mode = 'drag'; clearTimeout(press.timer); fab.classList.add('is-dragging'); fab.classList.remove('is-settling'); }
    if (press.mode === 'drag') {
      const box = document.body.getBoundingClientRect();
      fab.style.left = Math.min(box.width - FAB, Math.max(0, e.clientX - box.left - press.dx)) + 'px';
      fab.style.top = Math.min(box.height - FAB, Math.max(0, e.clientY - box.top - press.dy)) + 'px';
    }
  });
  const release = (e, cancelled) => {
    if (!press || e.pointerId !== press.id) return;
    const was = press;
    press = null;
    clearTimeout(was.timer);
    fab.classList.remove('is-dragging');
    if (was.mode === 'drag') {
      const box = document.body.getBoundingClientRect();
      const rect = fab.getBoundingClientRect();
      saveSetting('ghostRest', restFromDrop({ x: rect.left - box.left, y: rect.top - box.top },
        { width: box.width, height: box.height, size: FAB, top: $('topbar')?.offsetHeight || 0, bottom: bottomReserve() }));
      spot = null;
      place({ animate: true });
      return;
    }
    if (was.mode === 'hold') { if (cancelled) listener?.cancel(); else stopListening(); return; }
    if (cancelled) return;
    if (pressKind({ ms: Date.now() - was.at, moved: was.far }) === 'tap' || !canListen()) toggle();
  };
  fab.addEventListener('pointerup', (e) => release(e, false));
  fab.addEventListener('pointercancel', (e) => release(e, true));
  // The keyboard (and assistive technology) has no pointer: Enter and Space open the panel.
  fab.addEventListener('click', (e) => { if (e.detail === 0) toggle(); });
  fab.addEventListener('contextmenu', (e) => e.preventDefault());
  document.body.append(fab);
  // A file held over the button opens the panel, which takes it.
  fab.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) setOpen(true, { focus: false }); });
}

// ---- the panel ---------------------------------------------------------------

function buildPanel() {
  const mascot = createMascot();
  const big = createMascot();
  big.el.classList.add('gh-intro-mascot');
  const name = h('strong', { class: 'gh-name', text: t('ghost_name') });
  const line = h('span', { class: 'gh-line', role: 'status' });
  const speakBtn = iconButton(sprite('speaker-off'), t('ghost_speakOff'), () => {
    saveSetting('ghostSpeak', !prefs.speak);
    if (!prefs.speak) speaker?.stop();
    render();
  }, 'gh-speak');
  const menuBtn = iconButton('dots', t('ghost_menu'), () => openMenu(menuItems(), menuBtn));
  const closeBtn = iconButton('x', t('ghost_close'), () => close());
  const mascotBtn = h('button', { type: 'button', class: 'gh-head-mascot', onclick: () => { if (speaker?.speaking) speaker.stop(); } }, mascot.el);
  const head = h('header', { class: 'gh-head' }, mascotBtn, h('div', { class: 'gh-title' }, name, line), h('span', { class: 'spacer' }),
    speaker?.supported ? speakBtn : null, menuBtn, closeBtn);

  const banner = h('div', { class: 'gh-banner', hidden: true });
  const waiting = h('div', { class: 'gh-waiting', hidden: true });
  const confirms = h('div', { class: 'gh-confirms', hidden: true });
  const files = cardList({ limit: 3 });
  const intro = h('div', { class: 'gh-intro', hidden: true });
  const chatBox = h('div', { class: 'gh-chat' });
  const dockBox = h('div', { class: 'gh-dockbox' });
  const voiceSlot = h('div', { class: 'gh-voiceslot' });
  const talk = h('button', { type: 'button', class: 'gh-talk', 'aria-pressed': 'false' }, icon(sprite('mic')));
  const quick = h('div', { class: 'gh-quick', role: 'group' },
    QUICK_ACTIONS.map((a) => h('button', { type: 'button', class: 'gh-chip', dataset: { action: a.id }, onclick: () => quickAction(a) })));
  const actions = h('div', { class: 'gh-actions' }, talk, quick);
  const firstInput = h('textarea', { class: 'cv-input gh-first-input', rows: '1', enterkeyhint: 'send', autocomplete: 'off' });
  const firstSend = h('button', { type: 'button', class: 'btn primary cv-send' });
  const first = h('div', { class: 'cv-composer gh-first' }, h('div', { class: 'cv-inputrow' }, firstInput, h('div', { class: 'cv-buttons' }, firstSend)));
  const composerBox = h('div', { class: 'gh-composerbox' });
  const note = h('p', { class: 'gh-note muted', hidden: true });

  const sendFirst = () => { const text = firstInput.value.trim(); if (!text) return; firstInput.value = ''; growFirst(); ask(text); };
  const growFirst = () => { firstInput.style.height = 'auto'; firstInput.style.height = Math.min(firstInput.scrollHeight, 160) + 'px'; firstSend.disabled = !firstInput.value.trim(); };
  firstInput.addEventListener('input', growFirst);
  // As in the chat box: on a touch screen Enter is a new line and the button sends.
  const touchTyping = window.matchMedia('(pointer: coarse)');
  firstInput.setAttribute('enterkeyhint', touchTyping.matches ? 'enter' : 'send');
  firstInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    if (touchTyping.matches && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    sendFirst();
  });
  firstSend.addEventListener('click', sendFirst);

  // The talk button: hold to speak, or tap to start and tap again to stop.
  let down = 0;
  let heldTalk = false;
  let holdTimer = null;
  talk.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault(); // the message box keeps the keyboard where it is
    down = Date.now();
    heldTalk = false;
    try { talk.setPointerCapture(e.pointerId); } catch (err) { /* synthetic */ }
    speaker?.stop();
    if (listener?.listening) return; // this press is the tap that stops
    holdTimer = setTimeout(() => { heldTalk = true; startListening({ held: true }); }, 320);
  });
  const up = (cancelled) => {
    if (!down) return;
    clearTimeout(holdTimer);
    const ms = Date.now() - down;
    down = 0;
    if (heldTalk) { heldTalk = false; if (cancelled) listener?.cancel(); else stopListening(); return; }
    if (cancelled) return;
    if (pressKind({ ms }) !== 'tap') return;
    if (listener?.listening) stopListening(); else startListening({ held: false });
  };
  talk.addEventListener('pointerup', () => up(false));
  talk.addEventListener('pointercancel', () => up(true));
  talk.addEventListener('click', (e) => { if (e.detail === 0) { if (listener?.listening) stopListening(); else startListening({ held: false }); } });
  talk.addEventListener('contextmenu', (e) => e.preventDefault());

  panel = h('aside', { id: 'ghost-panel', class: 'gh-panel', role: 'dialog', 'aria-modal': 'false', tabindex: '-1', hidden: true },
    head, banner, waiting, confirms, files.el, intro, chatBox, dockBox, voiceSlot, actions, first, composerBox, note);
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); if (listener?.listening) listener.cancel(); else close(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, select, button, a, summary, [tabindex="0"]')) return;
    if (chat?.dock.key(e)) return;
    if (e.key.length === 1 && e.key !== ' ') focusInput();
  });
  // Files for Ghost: into its message, starting it first when it is not running.
  dropZone(panel, () => {
    if (chat) return chat.composer.zone();
    if (!ghostStatus().enabled) return null;
    return { text: () => t('drop_over', { to: t('ghost_name') }), take: async (items) => {
      try { await data.open(); mountChat(); if (chat) give(chat.composer.zone(), items); } catch (e) { fail(e); }
    } };
  });
  document.body.append(panel);
  parts = { mascot, big, name, line, speakBtn, menuBtn, closeBtn, banner, waiting, confirms, intro, chatBox, dockBox, voiceSlot, talk, quick, actions, first, firstInput, firstSend, composerBox, note, growFirst };
  growFirst();
}

function focusInput() {
  if (!panel || panel.hidden) return;
  if (chat && !chat.composer.el.hidden && !parts.composerBox.hidden) chat.composer.focus();
  else if (!parts.first.hidden) parts.firstInput.focus({ preventScroll: true });
  else panel.focus({ preventScroll: true });
}

function setOpen(next, { focus = true } = {}) {
  if (!fab || open === next) return;
  if (next && !panel) buildPanel();
  open = next;
  if (panel) panel.hidden = !open;
  document.body.classList.toggle('gh-open', open);
  setAttr(fab, 'aria-expanded', String(open));
  if (open) {
    mountChat();
    render();
    chat?.shown();
    // A phone's keyboard would cover half of what was just opened.
    if (focus && !coarsePointer.matches) focusInput(); else if (focus) panel.focus({ preventScroll: true });
  } else {
    if (voiceUi.phase === 'listening' && !voiceUi.held) listener?.cancel();
    if (panel?.contains(document.activeElement)) { if (wb.activeSession()) wb.focusTerminal(); else fab.focus({ preventScroll: true }); }
    render();
    look();
  }
}
const close = () => setOpen(false);
const toggle = () => setOpen(!open);
export const openGhost = () => setOpen(true);

function menuItems() {
  const s = ghostStatus();
  const running = s.state === 'running';
  return [
    { label: t('ghost_fresh'), icon: 'plus', disabled: !s.enabled || !s.opened, action: async () => {
      if (await askDialog({ title: t('ghost_fresh'), body: t('ghost_freshConfirm'), okLabel: t('ghost_fresh') })) data.restart(true).catch(fail);
    } },
    { label: t('ghost_restart'), icon: 'refresh', disabled: !s.enabled || !s.opened, action: () => data.restart(false).catch(fail) },
    { label: t('ghost_stop'), icon: 'x', disabled: !running, action: () => data.stop().catch(fail) },
    '-',
    { label: t('ghost_terminal'), icon: 'terminal', disabled: !s.session, action: showTerminal },
    { label: t('ghost_dock'), icon: fab.dataset.side === 'left' ? 'right' : 'left', action: () => {
      const rest = prefs.rest || restHere();
      saveSetting('ghostRest', { side: fab.dataset.side === 'left' ? 'right' : 'left', y: rest.y });
      spot = null;
      place({ animate: true });
    } },
    { label: t('ghost_settings'), icon: 'settings', action: () => openSettings('ghost') },
  ];
}

// Ghost's own terminal: where a dialog of its agent CLI that the chat cannot show is answered.
function showTerminal() {
  const session = ownSession();
  if (session) openPeek(session, { onOpen: (name) => { if (narrow.matches) close(); wb.openSession(name, { title: t('ghost_name') }); } });
}

// ---- the conversation: the chat view's parts, bound to Ghost's session --------------

function unmountChat() {
  if (!chat) return;
  for (const off of chat.offs) off();
  chat.composer.destroy();
  chat.thread.destroy();
  chat.store.destroy();
  chat = null;
  parts?.chatBox.replaceChildren();
  parts?.dockBox.replaceChildren();
  parts?.composerBox.replaceChildren();
}

function mountChat() {
  const session = ownSession();
  if (chat && chat.session === session) return;
  unmountChat();
  if (!session || !panel) return;
  const info = () => store.session(session);
  const status = () => activity(info());
  const agent = () => t('ghost_name');
  const cs = createChatStore(session, { startedAt: () => info()?.since || 0 });
  const thread = createThread({
    store: cs, agent,
    working: () => status() === 'busy' && !cs.state.pending.length,
    since: () => info()?.since || 0,
    onTerminal: showTerminal,
    onCompose: () => composer.focus(),
    onChanges: () => {},
  });
  const dock = createDock({ store: cs, agent, onTerminal: showTerminal, mode: () => cs.state.meta?.permissionMode, send: (sends) => sendAll(session, sends) });
  const composer = createComposer({ session, store: cs, agent, status, online: () => store.data.online, onSent: () => { sentAt = Date.now(); thread.toEnd(); } });
  parts.chatBox.replaceChildren(thread.el);
  parts.dockBox.replaceChildren(dock.el);
  parts.composerBox.replaceChildren(composer.el);
  composer.takesFiles(thread.el);

  const seen = new Set();
  const mountedAt = Date.now();
  let first = true;      // the first page is history: neither announced nor read aloud
  let spoken = null;
  let wasWorking = false;
  const paint = () => {
    if (!chat || chat.store !== cs) return;
    dock.render();
    composer.render();
    thread.render();
    const steps = cs.state.steps;
    if (cs.state.status === 'ready') {
      const reply = newestReply(steps, seen);
      for (const s of steps) if (s.type === 'assistant') seen.add(s.id + ':' + (s.rev ?? 0));
      const working = status() === 'busy';
      const answer = finalAnswer(steps, { working });
      // ...unless it is the answer to what was just asked here (a conversation that began with it).
      const history = first && sentAt < mountedAt;
      first = false;
      if (history) spoken = answer?.id || null;
      else {
        if (reply) { repliedAt = Date.now(); clearTimeout(replyTimer); replyTimer = setTimeout(render, 2700); }
        // Read aloud once, when the turn is over: the last thing said, without its code.
        if (answer && answer.id !== spoken && (wasWorking || reply) && !working) {
          spoken = answer.id;
          if (prefs.speak && !listener?.listening) speaker?.speak(speakable(answer.text));
        }
      }
      wasWorking = working;
    }
    if (draft && !composer.el.hidden) { const text = draft; draft = ''; fillComposer(text); }
    render();
  };
  const repaint = () => schedule(paint);
  chat = {
    session, store: cs, thread, dock, composer,
    shown() { cs.update(); thread.restore(thread.scroll()); composer.resize(); },
    offs: [cs.on(repaint), store.on('sessions', repaint), store.on('online', repaint)],
  };
  paint();
}

/** Put text into the message box, for the user to finish or send. */
function fillComposer(text) {
  setOpen(true, { focus: false });
  const input = chat && !parts.composerBox.hidden ? chat.composer.el.querySelector('.cv-input') : !parts.first.hidden ? parts.firstInput : null;
  if (!input) { draft = text; return; }
  input.value = input.value && !/\s$/.test(input.value) ? input.value + ' ' + text : input.value + text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus({ preventScroll: true });
  try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* not a text field */ }
}

// ---- talking to Ghost ----------------------------------------------------------

/** Send `text` to Ghost, starting it first when it is not running. */
function ask(text) {
  const said = String(text || '').trim();
  if (!said) return;
  if (!ghostStatus().enabled) { toast(t('ghost_err_assistant.disabled'), 'error'); return; }
  setOpen(true, { focus: false });
  outbox.push(said);
  pump();
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function pump() {
  if (pumping) return;
  pumping = true;
  render();
  try {
    const started = ghostStatus().state !== 'running';
    if (started) await data.open();
    mountChat();
    const session = ownSession();
    if (!session) throw new Error(t('ghost_crashed'));
    // An agent that is still starting may lose what is typed into it.
    const until = Date.now() + READY_WAIT_MS;
    while (started && Date.now() < until && ['unknown', 'busy'].includes(sessionStatus(store.session(session)))) await wait(250);
    while (outbox.length) {
      const text = outbox[0];
      if (!await sendAll(session, [messageSend(text)])) break;
      outbox.shift();
      sentAt = Date.now();
      chat?.thread.toEnd();
    }
  } catch (e) {
    fail(e);
  } finally {
    // What could not be sent goes back to the box: nothing the user said is lost.
    if (outbox.length) { const kept = outbox.join('\n'); outbox = []; fillComposer(kept); }
    pumping = false;
    render();
  }
}

function quickAction(action) {
  const prompt = t(action.prompt);
  if (action.compose) fillComposer(prompt);
  else ask(prompt);
}

// ---- voice -----------------------------------------------------------------------

const canListen = () => !!listener?.supported && ghostStatus().enabled && store.data.online;

function startListening({ held }) {
  if (!canListen() || listener.listening) return;
  clearTimeout(voiceUi.timer);
  speaker?.stop();
  voiceUi = { phase: 'listening', text: '', timer: null, held };
  if (!listener.start()) {
    voiceUi = { phase: 'off', text: '', timer: null, held: false };
    if (listener.error) toast(t('dict_err_' + listener.error), 'error');
  }
  render();
}
function stopListening() {
  if (listener?.listening) listener.stop();
}

function heardAll(text) {
  const held = voiceUi.held;
  voiceUi = { phase: 'off', text: '', timer: null, held: false };
  if (!text) { toast(t('ghost_nothingHeard')); render(); return; }
  if (prefs.voiceMode === 'review') { fillComposer(text); render(); return; }
  // Sent after a moment in which it can still be taken back.
  voiceUi = { phase: 'undo', text, held, timer: setTimeout(() => sendHeard(), UNDO_MS) };
  render();
}
function sendHeard() {
  if (voiceUi.phase !== 'undo') return;
  const text = voiceUi.text;
  clearTimeout(voiceUi.timer);
  voiceUi = { phase: 'off', text: '', timer: null, held: false };
  ask(text);
  render();
}
function undoHeard() {
  if (voiceUi.phase !== 'undo') return;
  const text = voiceUi.text;
  clearTimeout(voiceUi.timer);
  voiceUi = { phase: 'off', text: '', timer: null, held: false };
  fillComposer(text); // taken back, not thrown away
  render();
}

function buildVoice() {
  const label = h('span', { class: 'gh-voice-label', role: 'status' });
  const text = h('p', { class: 'gh-voice-text', 'aria-live': 'polite' });
  const bar = h('span', { class: 'gh-voice-bar', 'aria-hidden': 'true' });
  const undo = h('button', { type: 'button', class: 'btn gh-voice-undo', onclick: undoHeard });
  const now = h('button', { type: 'button', class: 'btn primary gh-voice-now', onclick: sendHeard });
  const cancel = h('button', { type: 'button', class: 'btn gh-voice-cancel', onclick: () => listener?.cancel() });
  voiceBox = h('div', { class: 'gh-voice', hidden: true }, h('div', { class: 'gh-voice-head' }, h('span', { class: 'gh-voice-dot', 'aria-hidden': 'true' }), label), text, bar,
    h('div', { class: 'gh-voice-actions' }, cancel, undo, now));
  Object.assign(voiceBox, { parts: { label, text, bar, undo, now, cancel } });
  document.body.append(voiceBox);
}

// Beside the button while the panel is closed, inside the panel otherwise.
function placeVoice() {
  if (!voiceBox || voiceBox.hidden) return;
  const inPanel = open && parts;
  if (inPanel && voiceBox.parentNode !== parts.voiceSlot) parts.voiceSlot.append(voiceBox);
  if (!inPanel && voiceBox.parentNode !== document.body) document.body.append(voiceBox);
  voiceBox.classList.toggle('is-floating', !inPanel);
  if (inPanel) { voiceBox.style.left = voiceBox.style.top = voiceBox.style.right = voiceBox.style.bottom = ''; return; }
  const box = document.body.getBoundingClientRect();
  const rect = fab.getBoundingClientRect();
  const left = fab.dataset.side === 'left';
  voiceBox.style.left = left ? Math.round(rect.right - box.left + 10) + 'px' : '';
  voiceBox.style.right = left ? '' : Math.round(box.right - rect.left + 10) + 'px';
  voiceBox.style.bottom = Math.max(8, Math.round(box.bottom - rect.bottom)) + 'px';
  voiceBox.style.top = '';
}

function renderVoice() {
  if (!voiceBox) return;
  const p = voiceBox.parts;
  const listening = voiceUi.phase === 'listening';
  const undo = voiceUi.phase === 'undo';
  voiceBox.hidden = !listening && !undo;
  if (voiceBox.hidden) return;
  voiceBox.dataset.phase = voiceUi.phase;
  const heard = listening ? listener.text : voiceUi.text;
  setText(p.label, undo ? t('ghost_sendingIn') : !heard ? t('ghost_speakNow') : voiceUi.held ? t(prefs.voiceMode === 'review' ? 'ghost_releaseReview' : 'ghost_release') : t('ghost_stListening'));
  setText(p.text, heard);
  setAttr(p.text, 'aria-label', t('ghost_heard'));
  p.text.hidden = !heard;
  p.bar.hidden = !undo;
  p.undo.hidden = !undo;
  p.now.hidden = !undo;
  p.cancel.hidden = !listening || voiceUi.held; // a finger that holds the button cannot press it
  setText(p.undo, t('ghost_undo'));
  setText(p.now, t('ghost_sendNow'));
  setText(p.cancel, t('ghost_cancel'));
  placeVoice();
}

// ---- drawing -----------------------------------------------------------------------

function goTo(session) {
  if (narrow.matches) close();
  wb.openSession(session);
}

function renderWaiting(waiting) {
  const own = ghostStatus().workspaceId;
  const others = waiting.sessions.filter((s) => s.workspaceId !== own && s.waitingFor !== 'files'); // those have a card
  parts.waiting.hidden = !others.length;
  const sig = others.map((s) => s.name + ':' + (s.notice ? 'n' : s.asked ? 'q' : 'a')).join('|') + '#' + document.documentElement.lang;
  if (parts.waiting.dataset.sig === sig) return;
  parts.waiting.dataset.sig = sig;
  const shown = others.slice(0, 3);
  parts.waiting.replaceChildren(
    h('h3', { class: 'gh-sub', text: t('ghost_waiting') }),
    h('ul', { class: 'gh-waitlist' }, shown.map((s) => h('li', {},
      h('span', { class: 'dot st-perms', 'aria-hidden': 'true' }),
      h('span', { class: 'gh-waittext', text: t(s.notice ? 'ghost_waitNotice' : s.asked ? 'ghost_waitQuestion' : 'ghost_waitApproval', { name: sessionLabel(s.name, s) }) }),
      h('button', { type: 'button', class: 'btn gh-mini', text: t('ghost_go'), onclick: () => goTo(s.name) })))),
    ...(others.length > shown.length ? [h('p', { class: 'muted gh-morewait', text: t('ghost_more', { n: others.length - shown.length }) })] : []));
}

function renderConfirms() {
  const list = ghostStatus().confirmations || [];
  parts.confirms.hidden = !list.length;
  const sig = list.map((c) => c.id).join('|') + '#' + document.documentElement.lang;
  if (parts.confirms.dataset.sig === sig) return;
  parts.confirms.dataset.sig = sig;
  parts.confirms.replaceChildren(...list.map((c) => {
    const kill = c.action === 'kill';
    const answer = async (approve, buttons) => {
      for (const b of buttons) b.disabled = true;
      try { await data.decide(c.id, approve); } catch (e) { fail(e); await data.load(); }
    };
    const allow = h('button', { type: 'button', class: 'btn danger gh-approve', text: t('ghost_approve') });
    const deny = h('button', { type: 'button', class: 'btn gh-deny', text: t('ghost_deny') });
    allow.addEventListener('click', () => answer(true, [allow, deny]));
    deny.addEventListener('click', () => answer(false, [allow, deny]));
    return h('div', { class: 'cv-card is-destructive gh-confirm', role: 'group', 'aria-label': t('ghost_confirmTitle'), dataset: { id: c.id, action: c.action } },
      h('div', { class: 'cv-card-head' }, h('span', { class: 'cv-mark is-waiting', 'aria-hidden': 'true' }, h('i')), h('h3', { class: 'cv-card-title', text: t('ghost_confirmTitle') })),
      h('div', { class: 'cv-card-body' },
        h('p', { class: 'cv-card-what', text: t(kill ? 'ghost_confirmKill' : 'ghost_confirmArchive', { name: c.target?.name || '' }) }),
        c.reason ? h('p', { text: t('ghost_confirmReason', { reason: c.reason }) }) : null,
        h('p', { class: 'muted', text: t(kill ? 'ghost_confirmKillHint' : 'ghost_confirmArchiveHint') })),
      h('div', { class: 'cv-card-actions' }, deny, allow));
  }));
}

function renderBanner(state) {
  const s = ghostStatus();
  let text = '';
  let action = null;
  let tone = '';
  const button = (label, run, cls = 'btn') => h('button', { type: 'button', class: cls, text: label, onclick: run });
  if (!store.data.online) { text = t('ghost_offline'); tone = 'error'; }
  else if (!s.enabled) { text = t('ghost_disabledTitle') + '. ' + t('ghost_disabledBody'); action = button(t('ghost_enable'), () => data.configure({ enabled: true }).catch(fail), 'btn primary'); }
  else if (s.error && s.state !== 'running' && s.state !== 'starting') {
    const known = 'ghost_err_' + s.error.code;
    text = t(known) !== known ? t(known) : t('ghost_failed', { message: s.error.message });
    tone = 'error';
    action = s.error.code === 'assistant.noAgent' ? null : s.error.code?.startsWith('assistant.agent') ? button(t('ghost_settings'), () => openSettings('ghost')) : button(t('ghost_retry'), () => data.open().catch(fail));
  } else if (state === 'error') { text = t('ghost_crashed'); tone = 'error'; action = button(t('ghost_restart'), () => data.restart(false).catch(fail)); }
  else if (s.restartNeeded) { text = t('ghost_restartNeeded'); action = button(t('ghost_restart'), () => data.restart(true).catch(fail)); }
  else if (s.state === 'starting' || pumping && s.state !== 'running') text = t('ghost_starting', { agent: agentName() });
  else if (s.state === 'stopped') text = t('ghost_stopped');
  else if (s.state === 'running' && !chatReadable()) { text = t('ghost_noChat', { agent: agentName() }); action = button(t('ghost_terminal'), showTerminal); }
  parts.banner.hidden = !text;
  setClass(parts.banner, 'gh-banner' + (tone ? ' is-' + tone : ''));
  const sig = text + '|' + tone + '|' + (action ? action.textContent : '');
  if (parts.banner.dataset.sig !== sig) { parts.banner.dataset.sig = sig; parts.banner.replaceChildren(...(text ? [h('span', { class: 'gh-banner-text', text }), action].filter(Boolean) : [])); }
}

// Whether the conversation of the agent Ghost runs on can be read here.
function chatReadable() {
  const id = ghostStatus().agentUsed;
  return hasChat(store.data.agents.find((a) => a.id === id) || { id });
}

function renderPanel(state, waiting) {
  const s = ghostStatus();
  const line = statusLine(state, { waiting: waiting.count, phase: s.state });
  parts.mascot.setState(state);
  parts.mascot.setLevel(listener?.level || 0);
  parts.big.setState(state);
  parts.big.setLevel(listener?.level || 0);
  panel.dataset.side = fab.dataset.side;
  setText(parts.name, t('ghost_name'));
  setText(parts.line, t(line.key, line.vars));
  setAttr(panel, 'aria-label', t('ghost_panel'));
  panel.dataset.state = state;
  for (const [button, label] of [[parts.menuBtn, 'ghost_menu'], [parts.closeBtn, 'ghost_close']]) { setAttr(button, 'aria-label', t(label)); setAttr(button, 'title', t(label)); }
  if (speaker?.supported) {
    const label = speaker.speaking ? t('ghost_stopSpeaking') : t(prefs.speak ? 'ghost_speakOn' : 'ghost_speakOff');
    setAttr(parts.speakBtn, 'aria-label', label);
    setAttr(parts.speakBtn, 'title', label);
    setAttr(parts.speakBtn, 'aria-pressed', String(prefs.speak));
    parts.speakBtn.querySelector('use').setAttribute('href', '#i-' + sprite(prefs.speak ? 'speaker' : 'speaker-off'));
  }
  renderBanner(state);
  renderWaiting(waiting);
  renderConfirms();

  const hasSession = !!s.session && !!chat;
  const usable = s.enabled && store.data.online;
  // Without a conversation to show, Ghost itself is: with who it is before the first message,
  // alone when the line above already says what is the matter (turned off, no connection, stopped).
  // (also while a session has no record to read yet: a new one, or an agent that keeps none)
  const showChat = hasSession && !['none', 'waiting', 'gone'].includes(chat.store.state.status);
  parts.intro.hidden = showChat;
  const greet = usable && !s.opened && !s.session;
  const introSig = (greet ? agentName() : '') + '|' + document.documentElement.lang;
  if (!parts.intro.hidden && parts.intro.dataset.sig !== introSig) {
    parts.intro.dataset.sig = introSig;
    parts.intro.replaceChildren(parts.big.el, ...(greet ? [h('h2', { text: t('ghost_introTitle') }), h('p', { text: t('ghost_introBody', { agent: agentName() }) }),
      h('p', { class: 'muted', text: t('ghost_introCost', { agent: agentName() }) })] : []));
  }
  parts.chatBox.hidden = !showChat;
  parts.dockBox.hidden = !hasSession;
  parts.composerBox.hidden = !hasSession || !usable;
  parts.first.hidden = hasSession || !usable;
  parts.actions.hidden = !usable;
  if (hasSession) chat.composer.el.hidden = false; // typing works whatever the record says
  setAttr(parts.firstInput, 'placeholder', t('chat_placeholder', { agent: t('ghost_name') }));
  setAttr(parts.firstInput, 'aria-label', t('chat_label', { agent: t('ghost_name') }));
  setText(parts.firstSend, t('chat_send'));
  parts.firstInput.disabled = pumping;

  const listening = !!listener?.listening;
  parts.talk.hidden = !listener?.supported;
  setAttr(parts.talk, 'aria-pressed', String(listening));
  setAttr(parts.talk, 'aria-label', t(listening ? 'ghost_talkStop' : 'ghost_talk'));
  setAttr(parts.talk, 'title', t(listening ? 'ghost_talkStop' : 'ghost_talk'));
  setAttr(parts.quick, 'aria-label', t('ghost_quick'));
  for (const chip of parts.quick.children) setText(chip, t(QUICK_ACTIONS.find((a) => a.id === chip.dataset.action).label));
  // Where the browser cannot listen, say so once, where the button would be.
  parts.note.hidden = !!listener?.supported || !usable;
  setText(parts.note, t('ghost_voiceMissing'));
}

function render() {
  if (!fab) return;
  const s = ghostStatus();
  const show = data.ghost.supported && data.ghost.loaded && s.enabled !== false;
  // Turned off, the button is gone; the settings bring it back.
  fab.hidden = !show && !open;
  if (!show && open && !s.enabled) { /* the panel says how to turn it on */ }
  const state = currentState();
  const waiting = waitingNow();
  fabMascot.setState(state);
  fabMascot.setLevel(listener?.level || 0);
  fab.dataset.state = state;
  document.documentElement.dataset.ghost = state;
  const count = badgeText(waiting.count);
  badge.hidden = !count;
  setText(badge, count);
  const hint = t(listener?.supported ? 'ghost_fabHint' : 'ghost_fabHintNoVoice');
  const line = statusLine(state, { waiting: waiting.count, phase: s.state });
  setAttr(fab, 'aria-label', t('ghost_open') + ' — ' + t(line.key, line.vars));
  setAttr(fab, 'title', hint + ' — ' + keyLabel('Alt+J'));
  if (open && panel) { mountChat(); renderPanel(state, waiting); }
  renderVoice();
  if (state !== lastState) { lastState = state; clearTimeout(replyTimer); if (state === 'speaking' && !speaker?.speaking) replyTimer = setTimeout(render, 2700); }
}
const repaint = () => schedule(render);

// ---- settings ------------------------------------------------------------------------

function buildSettings() {
  const enabled = h('input', { type: 'checkbox', id: 'ghost-set-enabled' });
  const agent = h('select', { id: 'ghost-set-agent' });
  const model = h('input', { type: 'text', id: 'ghost-set-model', class: 'mono', maxlength: '100', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const mode = h('select', { id: 'ghost-set-voice' }, h('option', { value: 'send' }), h('option', { value: 'review' }));
  const speak = h('input', { type: 'checkbox', id: 'ghost-set-speak' });
  const level = h('input', { type: 'checkbox', id: 'ghost-set-level' });
  const text = (key) => h('span', { dataset: { ghostText: key } });
  const hinted = (key, hint) => h('span', {}, text(key), h('small', { dataset: { ghostText: hint } }));
  const fields = {
    enabled: h('label', { class: 'field check' }, hinted('ghost_setEnabled', 'ghost_setEnabledHint'), enabled),
    agent: h('label', { class: 'field' }, text('ghost_setAgent'), agent),
    model: h('label', { class: 'field' }, text('model'), model),
    mode: h('label', { class: 'field' }, text('ghost_setVoice'), mode),
    speak: h('label', { class: 'field check' }, hinted('ghost_setSpeak', 'ghost_setSpeakHint'), speak),
    level: h('label', { class: 'field check' }, hinted('ghost_setLevel', 'ghost_setLevelHint'), level),
  };
  const privacy = h('p', { class: 'field-hint', dataset: { ghostText: 'ghost_setPrivacy' } });
  const missing = h('p', { class: 'note', id: 'ghost-set-missing' });
  const box = h('fieldset', { id: 'ghost-settings', class: 'gh-settings set-group' },
    fields.enabled, fields.agent, fields.model, fields.mode, fields.speak, fields.level, missing, privacy);
  registerSection({ id: 'ghost', title: 'ghost_setTitle', icon: 'ghost', order: 70, build: (body) => body.append(box), when: () => data.ghost.supported });

  enabled.addEventListener('change', () => data.configure({ enabled: enabled.checked }).then(() => { if (!enabled.checked) close(); }, (e) => { fail(e); sync(); }));
  // A model belongs to its agent: another one starts with its own default.
  agent.addEventListener('change', () => data.configure({ agent: agent.value || null, model: null }).catch((e) => { fail(e); sync(); }));
  const modelAgent = () => ghostStatus().agent || ghostStatus().agentUsed;
  const models = modelPicker(model, { agent: modelAgent });
  let modelsOf = null;
  model.addEventListener('blur', () => { if (model.value.trim() !== (ghostStatus().model || '')) data.configure({ model: model.value.trim() || null }).catch((e) => { fail(e); sync(); }); });
  mode.addEventListener('change', () => saveSetting('ghostVoiceMode', mode.value));
  speak.addEventListener('change', () => { saveSetting('ghostSpeak', speak.checked); if (!speak.checked) speaker?.stop(); repaint(); });
  level.addEventListener('change', () => saveSetting('ghostLevel', level.checked));

  function sync() {
    const s = ghostStatus();
    for (const node of box.querySelectorAll('[data-ghost-text]')) setText(node, t(node.dataset.ghostText));
    box.hidden = !data.ghost.supported;
    enabled.checked = !!s.enabled;
    const usable = store.data.agents.filter((a) => a.id !== 'shell' && (a.available || a.id === s.agent));
    const first = s.agent ? null : s.agentUsed;
    const auto = first ? t('ghost_setAgentAuto', { agent: store.agentName(first) }) : t('ghost_setAgentNone');
    const sig = usable.map((a) => a.id + a.name).join('|') + auto;
    if (agent.dataset.sig !== sig) {
      agent.dataset.sig = sig;
      agent.replaceChildren(h('option', { value: '', text: auto }), ...usable.map((a) => h('option', { value: a.id, text: a.name })));
    }
    agent.value = s.agent || '';
    agent.disabled = !s.enabled;
    if (document.activeElement !== model) model.value = s.model || '';
    model.placeholder = t('modelDefault');
    model.disabled = !s.enabled;
    fields.model.hidden = !agentCan(store.data.agents.find((a) => a.id === modelAgent()), 'model').ok;
    if (modelsOf !== modelAgent()) { modelsOf = modelAgent(); models.sync(); }
    mode.options[0].textContent = t('ghost_setVoiceSend');
    mode.options[1].textContent = t('ghost_setVoiceReview');
    mode.value = prefs.voiceMode;
    speak.checked = prefs.speak;
    level.checked = prefs.level;
    const can = support();
    fields.mode.hidden = fields.level.hidden = !can.recognition;
    fields.speak.hidden = !can.synthesis;
    privacy.hidden = !can.recognition;
    const lacks = [!can.recognition && t('ghost_voiceMissing'), !can.synthesis && t('ghost_setNoSpeech')].filter(Boolean).join(' ');
    missing.hidden = !lacks;
    setText(missing, lacks);
  }
  data.onGhost(sync);
  store.on('agents', sync);
  onLang(sync);
  for (const key of ['ghostVoiceMode', 'ghostSpeak', 'ghostLevel']) onSetting(key, sync);
  sync();
}

// ---- start ------------------------------------------------------------------------------

export function init() {
  addStrings(chatStrings); // the chat parts used here bring their words, whoever loads first
  addStrings(strings);
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/assistant.css?v=3.0.0' }));

  listener = createListener({
    meter: () => prefs.level,
    onChange: () => { if (!listener.listening && voiceUi.phase === 'listening') { const error = listener.error; voiceUi = { phase: 'off', text: '', timer: null, held: voiceUi.held }; if (error) toast(t('dict_err_' + error), 'error'); } repaint(); },
    onDone: (text) => heardAll(text),
  });
  speaker = createSpeaker({ onChange: repaint });
  buildFab();
  buildVoice();
  buildSettings();

  COMMANDS.push(
    { id: 'ghost.open', title: () => t('ghost_cmd'), icon: 'agent', key: { code: 'KeyJ' }, hint: keyLabel('Alt+J'), passthrough: true, run: () => toggle(), when: () => data.ghost.supported && ghostStatus().enabled },
    { id: 'ghost.talk', title: () => t('ghost_cmdTalk'), icon: 'agent', run: () => { setOpen(true, { focus: false }); if (listener.listening) stopListening(); else startListening({ held: false }); }, when: () => canListen() },
    { id: 'ghost.needs', title: () => t('ghost_cmdNeeds'), icon: 'agent', run: () => ask(t('ghost_qaNeedsPrompt')), when: () => data.ghost.supported && ghostStatus().enabled },
  );
  // What the server wrote itself, in the user's language.
  noticeTexts.push((n) => (n.code === 'assistant.confirm'
    ? { title: t('ghost_name'), body: t('ghost_confirmNotice', { action: t(n.params?.action === 'archive' ? 'ghost_actArchive' : 'ghost_actKill'), name: n.params?.name || '' }) } : null));
  failTexts.push((err) => { const key = 'ghost_err_' + (err?.data?.code || err?.code || ''); return t(key) !== key ? t(key) : null; });

  data.onGhost(() => {
    // The session ended (stopped, restarted): the conversation shown is of the one that is there now.
    if (chat && chat.session !== ownSession()) { unmountChat(); if (open) mountChat(); }
    repaint();
  });
  for (const topic of ['sessions', 'workspaces', 'online', 'agents']) store.on(topic, repaint);
  onLang(repaint);
  onSetting('ghostRest', () => { spot = null; place({ animate: true }); });

  // The button keeps clear of whatever takes room at the bottom, and of a resized window.
  new ResizeObserver(() => place()).observe(document.body);
  const keybar = $('keybar');
  if (keybar) {
    new ResizeObserver(() => place()).observe(keybar);
    new MutationObserver(() => place()).observe(keybar, { attributes: true, attributeFilter: ['hidden'] });
  }
  narrow.addEventListener?.('change', () => place());
  // ...and of the controls that come, go, scroll or slide under it.
  new MutationObserver((records) => { if (records.some((r) => !r.target.closest?.('.gh-fab, .gh-voice'))) look(); })
    .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'style', 'open', 'inert'] });
  for (const type of ['scroll', 'transitionend', 'animationend', 'toggle', 'load']) document.addEventListener(type, (e) => { if (!e.target.closest?.('.gh-fab, .gh-voice')) look(); }, { capture: true, passive: true });
  setInterval(() => look(), 2000); // what happens inside a terminal's frame tells nobody
  // Escape closes the panel also when nothing in it has the focus (never from a terminal or a field elsewhere).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !open || e.defaultPrevented || document.querySelector('dialog[open], .menu, .pop:popover-open')) return;
    const at = document.activeElement;
    if (at && at !== document.body && at !== fab) return;
    if (listener.listening) listener.cancel(); else close();
  });
  // Somebody starts to talk or type elsewhere: a voice reading aloud gets out of the way.
  document.addEventListener('pointerdown', (e) => { if (speaker.speaking && !e.target.closest?.('.gh-speak')) speaker.stop(); }, true);

  place();
  render();
  return data.start().then(() => { place(); render(); });
}
