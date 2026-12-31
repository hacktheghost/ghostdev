// Files for agents: dropped, pasted or picked anywhere in the app. Every place that takes files
// says so once with dropZone(); what happens then is the same everywhere: the files go to the
// server, and their paths into the prompt of the agent they were given to. docs/files-drop.md.
import { h, icon, iconButton, setText } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { canReveal, reveal } from '../core/external.js';
import { bytes } from '../core/format.js';
import { atLeast } from '../core/role.js';
import * as store from '../core/store.js';
import { copyWithToast } from '../ui/clipboard.js';
import { toast } from '../ui/toast.js';
import { t, addStrings, onLang } from '../i18n/index.js';
import strings from '../i18n/drop.js';
import { DRAG_TYPE, carries, droppedItems, filesOf, filesToTake, isImage, linksOf, pastedItems, pickedItems, problem, titleOf } from './files.js';
import { Cancelled, Unreadable, createUpload } from './transport.js';

addStrings(strings);

const DONE_MS = 12000;
const MB = 1048576;
// Until the server has said its own.
export const limits = { file: 1024 * MB, total: 4096 * MB, files: 1000, folderFile: 2048 * MB, folderFiles: 5000, folder: '.ghostdev/inbox', keepDays: 30, enabled: true };
export const limitText = () => t('drop_limit', { max: bytes(limits.file) });

// ---- words -------------------------------------------------------------------

const CODES = {
  'drops.tooMany': 'drop_e_tooMany', 'drops.badName': 'drop_e_badName', 'drops.gone': 'drop_e_gone', 'drops.busy': 'drop_e_busy', 'drops.notFound': 'drop_e_notFound',
  'drops.decided': 'drop_e_decided', 'drops.noRequest': 'drop_e_decided', 'drops.badLink': 'drop_e_badLink', 'fs.noSpace': 'drop_e_noSpace',
  'files.readOnly': 'drop_e_off', 'files.disabled': 'drop_e_off', 'session.notFound': 'drop_e_noSession', 'workspace.notFound': 'drop_e_noWorkspace',
};
/** An error of an upload in plain words. */
export function sayError(error) {
  if (error instanceof Unreadable) return t('drop_e_unreadable', { name: error.file });
  const code = error.data?.code, p = error.data?.params || {};
  if (code === 'drops.tooLarge') return t('drop_e_tooLarge', { name: p.name, max: p.maxMb + ' M' });
  if (code === 'drops.totalTooLarge') return t('drop_e_totalTooLarge', { max: p.maxMb + ' M' });
  if (CODES[code]) return t(CODES[code], p);
  if (error.status === 413) return t('drop_e_proxy');
  if (error.status === 0) return t('drop_e_lost');
  return error.message;
}
export const nameOf = (items) => { const { name, more } = titleOf(items); return more ? t('drop_andMore', { name, n: more }) : name; };

export function clip() {
  const host = document.getElementById('i-blank')?.parentNode;
  if (host && !document.getElementById('i-paperclip')) {
    const NS = 'http://www.w3.org/2000/svg';
    const symbol = document.createElementNS(NS, 'symbol');
    symbol.id = 'i-paperclip';
    symbol.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 7');
    symbol.append(path);
    host.append(symbol);
  }
  return 'paperclip';
}

// ---- cards over the place the files were given to ------------------------------

const terminals = new Set(); // { frame, getSession }
const stacks = new Map();    // element (or null) -> its cards
let sheet = null;            // what a drag would do here: { el, text, note, area, until }
let timer = null;

export const frameOf = (session) => [...terminals].find((x) => x.frame.isConnected && x.getSession() === session)?.frame || null;
/** On screen, and not behind the chat of its session. */
export const shown = (el) => el.isConnected && !el.classList.contains('cv-behind') && (el.tagName !== 'IFRAME' || el.classList.contains('on')) && el.getBoundingClientRect().width > 0;

function place() {
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  for (const [anchor, el] of stacks) {
    if (!el.childElementCount || (anchor && !anchor.isConnected)) {
      // An upload goes on when its terminal is closed: its card moves to the window's corner.
      const left = [...el.children];
      el.remove();
      stacks.delete(anchor);
      if (left.length) stackAt(null).append(...left);
      continue;
    }
    el.hidden = !!anchor && !shown(anchor);
    if (el.hidden) continue;
    const rect = anchor ? anchor.getBoundingClientRect() : { top: 56, right: width, width, height: height - 64 };
    const top = rect.top + (anchor ? 52 : 0);
    Object.assign(el.style, { right: Math.max(8, width - rect.right + 8) + 'px', top: top + 'px', width: Math.max(220, Math.min(360, rect.width - 16)) + 'px',
      maxHeight: Math.max(120, rect.top + rect.height - top - 8) + 'px', zIndex: anchor?.closest('.gh-panel') ? 63 : 20 });
  }
  if (sheet && (Date.now() > sheet.until || !sheet.area.isConnected)) { sheet.el.remove(); sheet = null; }
  if (!stacks.size && !sheet) { clearInterval(timer); timer = null; }
}
function watch() {
  if (!timer) timer = setInterval(place, 200);
  place();
}
export function stackAt(anchor) {
  let stack = stacks.get(anchor);
  if (!stack) {
    stack = h('div', { class: 'dr-stack', role: 'region', 'aria-label': t('drop_files') });
    stacks.set(anchor, stack);
    document.body.append(stack);
    queueMicrotask(watch);
  }
  return stack;
}

// One card per drop; it says only what has happened.
function addCard(anchor, items) {
  const single = items.length === 1 && isImage(items[0].file) ? URL.createObjectURL(items[0].file) : null;
  const status = h('div', { class: 'dr-status', role: 'status' });
  const bar = h('progress', { max: '100', value: '0' });
  const actions = h('div', { class: 'dr-actions' });
  const name = h('div', { class: 'dr-name', text: nameOf(items) });
  let close = null, said = null;
  const card = h('div', { class: 'dr-card' },
    single ? h('img', { class: 'dr-thumb', src: single, alt: '' }) : h('div', { class: 'dr-thumb' }, icon(items.some((i) => i.path.includes('/')) ? 'folder' : 'file')),
    h('div', { class: 'dr-info' }, name, h('div', { class: 'dr-meta', text: bytes(items.reduce((n, i) => n + i.file.size, 0)) }), status, bar, actions),
    iconButton('x', t('dismiss'), () => (card.onClose ? card.onClose() : card.dismiss())));
  card.dismiss = () => {
    clearTimeout(close);
    if (single) URL.revokeObjectURL(single);
    card.remove();
  };
  // A card that needs nothing more goes by itself, unless it is being looked at.
  const arm = () => {
    clearTimeout(close);
    if (card.dataset.state !== 'done') return;
    close = setTimeout(() => (card.matches(':hover, :focus-within') ? arm() : card.dismiss()), DONE_MS);
  };
  // state: busy, done, warn or error. text: a function, asked again when the language changes.
  card.say = (state, text, buttons = []) => {
    said = [state, text, buttons];
    card.dataset.state = state;
    bar.hidden = state !== 'busy';
    setText(status, text());
    actions.replaceChildren(...buttons.map(([label, action]) => h('button', { type: 'button', class: 'btn', text: t(label), onclick: action })));
    arm();
  };
  card.progress = (pct) => { bar.value = pct; bar.setAttribute('aria-label', nameOf(items)); };
  card.relabel = () => said && card.say(...said);
  stackAt(anchor).append(card);
  watch();
  return card;
}
onLang(() => { for (const stack of stacks.values()) for (const card of stack.children) card.relabel?.(); });

// ---- giving files to a session ---------------------------------------------------

let running = 0;
/** Counts what is on its way: closing the page would lose it. */
export async function during(fn) { running += 1; try { return await fn(); } finally { running -= 1; } }
window.addEventListener('beforeunload', (e) => { if (running) e.preventDefault(); });

const percent = ({ sent, total }) => (total ? Math.floor((sent / total) * 100) : 100);
export const progressText = (p) => (p.waiting ? t('drop_waitingNet') : t('drop_uploading', { pct: percent(p), sent: bytes(p.sent), total: bytes(p.total) }));

// zone: { session | workspace, to(), insert?(text), anchor }. Without a session the files are
// only stored.
export async function attach(zone, items) {
  const card = addCard(zone.anchor || null, items);
  const wrong = problem(items, limits, bytes);
  if (wrong) { card.say('error', () => t(wrong.key, wrong.vars)); return; }
  const upload = createUpload(zone.session ? { s: zone.session } : { ws: zone.workspace }, items, (p) => { card.progress(percent(p)); if (card.dataset.state === 'busy') card.say('busy', () => progressText(p)); });
  const cancel = () => { upload.cancel(); card.dismiss(); };
  let saved = null;

  // Not for a session of another machine: its files are there.
  const show = () => reveal('drops/reveal', { id: saved.id });
  const shows = () => (canReveal() && !zone.session?.includes('@') && !zone.workspace?.includes('@') ? [['revealFile', show]] : []);

  const insert = async () => {
    const buttons = [['drop_insert', insert], ['drop_copy', copy], ...shows(), ['drop_remove', remove]];
    try {
      const answer = await post('drops/insert', { s: zone.session, id: saved.id, draft: !!zone.insert }, { timeout: 30000 });
      if (zone.insert) { zone.insert(answer.text); card.say('done', () => t('drop_inBox'), buttons.slice(1)); }
      else if (answer.inserted) card.say('done', () => t('drop_inserted', { to: zone.to() }), buttons.slice(1));
      else card.say('warn', () => t('drop_blocked', { to: zone.to() }), buttons);
    } catch (e) { card.say('error', () => t('drop_notInserted', { error: sayError(e) }), buttons); }
  };
  const copy = () => copyWithToast(saved.entries.join('\n'));
  const remove = async () => {
    try {
      await post('drops/remove', { id: saved.id });
      card.say('done', () => t('drop_removed'));
    } catch (e) { card.say('error', () => t('drop_removeFailed', { error: sayError(e) }), [['drop_copy', copy], ['drop_remove', remove]]); }
  };
  const start = () => during(async () => {
    card.onClose = cancel;
    card.say('busy', () => t('drop_starting'), [['cancel', cancel]]);
    try {
      await upload.run();
      saved = await upload.finish();
      card.onClose = null;
      if (zone.session) await insert();
      else card.say('done', () => t('drop_stored', { folder: limits.folder }), [['drop_copy', copy], ...shows(), ['drop_remove', remove]]);
    } catch (e) {
      if (e instanceof Cancelled) return;
      // What is there already stays for half an hour: trying again goes on from it.
      card.say('error', () => sayError(e), e.status === 0 ? [['retry', start], ['cancel', cancel]] : []);
      if (e.status !== 0) card.onClose = cancel;
    }
  });
  await start();
}

async function insertInto(zone, body) {
  try {
    const answer = await post('drops/insert', { s: zone.session, draft: !!zone.insert, ...body }, { timeout: 30000 });
    if (zone.insert) zone.insert(answer.text);
    else if (!answer.inserted) toast(t('drop_blockedShort', { to: zone.to() }), 'error');
  } catch (e) { toast(sayError(e), 'error'); }
}

// ---- the places ---------------------------------------------------------------------

const zones = new WeakMap(); // element -> (target) => zone or null
/**
 * `find(target)` answers what a drop on `target` would do, or null:
 *   { session | workspace, to(), insert?, anchor }  files for an agent (see attach)
 *   { take(items), text(), note?(), most? }         something of its own
 * `area`: the element to mark, by default the one registered.
 */
export const dropZone = (el, find) => { zones.set(el, find); };
function zoneAt(target) {
  for (let el = target?.nodeType === 1 ? target : target?.parentElement; el; el = el.parentElement) {
    const zone = zones.get(el)?.(target);
    if (zone) return { area: el, ...zone };
  }
  return null;
}
// An agent of this session is waiting for files: they answer it. Set by requests.js.
let claim = () => null;
export const setClaim = (fn) => { claim = fn; };

// A path of this machine means nothing, or another file, on the machine of that session.
const elsewhere = (zone, kind) => kind === 'path' && !!zone?.session?.includes('@');
const usable = (zone, kind) => {
  if (!zone || !atLeast('editor')) return false; // a Viewer gives nothing to anybody
  if (kind === 'files') return limits.enabled;
  return !!zone.session && (kind === 'link' ? !zone.insert : !elsewhere(zone, kind));
};
const sheetText = (zone, kind) => {
  if (elsewhere(zone, kind)) return [t('drop_elsewhere'), t('drop_elsewhereNote')];
  if (zone.text) return [zone.text(), zone.note?.() || ''];
  if (kind !== 'files') return [t(kind === 'path' ? 'drop_overPath' : 'drop_overLink', { to: zone.to() }), ''];
  const asked = zone.session && claim(zone.session);
  if (asked) return [t('drop_overRequest', { to: zone.to() }), limitText()];
  return [t(zone.session ? 'drop_over' : 'drop_overStore', { to: zone.to() }), t('drop_overNote', { folder: limits.folder, max: bytes(limits.file) })];
};

function showSheet(zone, kind) {
  if (sheet?.area !== zone.area) {
    sheet?.el.remove();
    sheet = { area: zone.area, text: h('strong', {}), note: h('span', {}) };
    sheet.el = h('div', { class: 'dr-sheet' }, h('div', { class: 'dr-sheet-box' }, sheet.text, sheet.note));
    // Above an open dialog too.
    (zone.area.closest('dialog') || document.body).append(sheet.el);
  }
  const [text, note] = sheetText(zone, kind);
  setText(sheet.text, text);
  setText(sheet.note, note);
  sheet.note.hidden = !note;
  const rect = zone.area.getBoundingClientRect();
  Object.assign(sheet.el.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
  // A dialog can be what "fixed" is measured from.
  const at = sheet.el.getBoundingClientRect();
  if (Math.abs(at.left - rect.left) > 1 || Math.abs(at.top - rect.top) > 1) Object.assign(sheet.el.style, { left: 2 * rect.left - at.left + 'px', top: 2 * rect.top - at.top + 'px' });
  sheet.el.classList.toggle('is-slim', rect.height < 90);
  sheet.until = Date.now() + 600; // dragover repeats for as long as the drag stays
  watch();
}
const hideSheet = () => { sheet?.el.remove(); sheet = null; };

export async function take(zone, data, dropped) {
  const kind = dropped ? carries(data.types) : 'files';
  if (kind === 'path') { insertInto(zone, { paths: [data.getData(DRAG_TYPE)] }); return; }
  if (kind === 'link') { const urls = linksOf(data.getData('text/uri-list')); if (urls.length) insertInto(zone, { urls }); return; }
  let items;
  try { items = await droppedItems(data, zone.most || limits.files); } catch (e) { toast(t('drop_e_unreadable', { name: e.message }), 'error'); return; }
  give(zone, items);
}
export function give(zone, items) {
  if (!items.length) { toast(t('drop_e_empty'), 'error'); return; }
  if (zone.take) zone.take(items);
  else if (!(zone.session && claim(zone.session)?.(items))) attach(zone, items);
}

// For the page (find: the zone under the pointer) and for the document of every terminal.
function listen(doc, find, onDrop = () => {}) {
  const on = (type, fn) => doc.addEventListener(type, fn, true);
  const over = (e) => {
    const kind = carries(e.dataTransfer?.types);
    if (!kind) return;
    const zone = find(e.target);
    if (!usable(zone, kind)) {
      // Never what a browser does with a file dropped on a page: leave for it.
      if (kind === 'files' || elsewhere(zone, kind)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
      if (elsewhere(zone, kind)) showSheet(zone, kind);
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    e.dataTransfer.dropEffect = 'copy';
    showSheet(zone, kind);
  };
  on('dragenter', over);
  on('dragover', over);
  on('drop', (e) => {
    const kind = carries(e.dataTransfer?.types);
    hideSheet();
    if (!kind) return;
    const zone = find(e.target);
    if (kind === 'files') e.preventDefault();
    if (!usable(zone, kind)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    onDrop();
    take(zone, e.dataTransfer, true);
  });
}
listen(document, zoneAt);

/** Files pasted into `el`: true when they were taken. */
export function takePaste(e, zone) {
  const files = limits.enabled && e.clipboardData && filesToTake(filesOf(e.clipboardData), e.clipboardData.getData('text/plain'));
  if (!files) return false;
  e.preventDefault();
  e.stopImmediatePropagation();
  give(zone, pastedItems(files));
  return true;
}

const terminalZone = (session, frame) => ({ session, area: frame, anchor: frame, to: () => agentName(session) });
export function agentName(session) {
  const info = store.session(session);
  return info?.agent && info.agent !== 'shell' ? store.agentName(info.agent) : t('terminal');
}

// Called for every document a terminal frame loads.
export function watchTerminal({ win, frame, getSession }) {
  for (const old of terminals) if (old.frame === frame || !old.frame.isConnected) terminals.delete(old);
  terminals.add({ frame, getSession });
  // Capture on the document: ahead of xterm, which would paste nothing, and of ttyd.
  listen(win.document, () => terminalZone(getSession(), frame), () => { win.focus(); win.term?.focus?.(); });
  win.document.addEventListener('paste', (e) => takePaste(e, terminalZone(getSession(), frame)), true);
}

// ---- the picker: the way in on a phone, and with a keyboard ---------------------------

export function pickFiles({ accept = '', camera = false, multiple = true } = {}, done) {
  const input = h('input', { type: 'file', multiple: multiple && !camera, class: 'dr-input', accept: accept || null, capture: camera ? 'environment' : null });
  input.addEventListener('change', () => { const items = pickedItems(input.files); input.remove(); if (items.length) done(items); });
  input.addEventListener('cancel', () => input.remove());
  // Inside the dialog: anything outside of it is inert.
  (document.querySelector('dialog[open]') || document.body).append(input);
  input.click();
}
export const pickFor = (zone) => {
  if (!limits.enabled) { toast(t('drop_e_off'), 'error'); return; }
  pickFiles({}, (items) => give(zone, items));
};
// The message boxes on the page, by session: one in front of its terminal gets the paths.
const boxes = new Map();
export function setBox(session, zone) { boxes.set(session, zone); return () => { if (boxes.get(session) === zone) boxes.delete(session); }; }
export function attachTo(session) {
  const box = boxes.get(session);
  pickFor(box && shown(box.anchor) ? box : terminalZone(session, frameOf(session)));
}
/** The entry of a terminal's menus. */
export const attachItem = (session) => ({ label: t('drop_attach'), icon: clip(), action: () => attachTo(session) });

// What the server allows. Again after a lost connection: it may be another version by then.
export async function readServer(query) {
  const answer = await get('drops', query, { timeout: 15000 });
  if (!query && answer.limits) Object.assign(limits, answer.limits, { folder: answer.folder, keepDays: answer.keepDays, enabled: answer.enabled });
  return answer;
}
