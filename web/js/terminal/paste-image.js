// Images pasted or dropped on a terminal. The agent runs on the server, so it cannot see the
// browser's clipboard: the image is uploaded and its path is pasted into that terminal.
import { h, iconButton } from '../core/dom.js';
import { post } from '../core/api.js';
import { bytes } from '../core/format.js';
import { copyWithToast } from '../ui/clipboard.js';
import { t, addStrings, onLang } from '../i18n/index.js';
import strings from '../i18n/paste.js';
import { filesOf, filesToTake, isImage } from './paste-files.js';

addStrings(strings);

const MAX_BYTES = 32 << 20; // as the server
const MAX_AT_ONCE = 20;
const DONE_MS = 12000;
const terminals = new Set(); // { frame, getSession }
const stacks = new Map();    // frame (or null) -> its cards
let drop = null;             // the "drop here" sheet: { el, frame, until }
let timer = null;

const frameOf = (session) => [...terminals].find((x) => x.frame.isConnected && x.getSession() === session)?.frame || null;
const shown = (frame) => frame.isConnected && frame.classList.contains('on') && frame.getBoundingClientRect().width > 0;

// ---- placing the cards and the drop sheet over their terminal ----
function place() {
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  for (const [frame, el] of stacks) {
    if (!el.childElementCount || (frame && !frame.isConnected)) {
      for (const card of [...el.children]) card.dismiss();
      el.remove();
      stacks.delete(frame);
      continue;
    }
    el.hidden = !!frame && !shown(frame);
    const rect = frame ? frame.getBoundingClientRect() : { right: width, bottom: height, width, height };
    Object.assign(el.style, {
      right: Math.max(8, width - rect.right + 8) + 'px', bottom: Math.max(8, height - rect.bottom + 8) + 'px',
      width: Math.max(220, Math.min(340, rect.width - 16)) + 'px', maxHeight: Math.max(120, rect.height - 16) + 'px',
    });
  }
  if (drop && (Date.now() > drop.until || !shown(drop.frame))) {
    drop.el.remove();
    drop = null;
  } else if (drop) {
    const rect = drop.frame.getBoundingClientRect();
    Object.assign(drop.el.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
  }
  if (!stacks.size && !drop) {
    clearInterval(timer);
    timer = null;
  }
}
const watch = () => {
  if (!timer) timer = setInterval(place, 150);
  place();
};

// ---- one card per image; it says only what has happened ----
function addCard(frame, file) {
  let stack = stacks.get(frame);
  if (!stack) {
    stack = h('div', { class: 'paste-cards', role: 'region', 'aria-label': t('paste_images') });
    stacks.set(frame, stack);
    document.body.append(stack);
  }
  const url = isImage(file) ? URL.createObjectURL(file) : null;
  const name = h('div', { class: 'paste-name', text: file.name || t('paste_image') });
  const meta = h('div', { class: 'paste-meta', text: bytes(file.size) });
  const status = h('div', { class: 'paste-status', role: 'status' });
  const actions = h('div', { class: 'paste-actions' });
  let close = null;
  let said = null;
  const card = h('div', { class: 'paste-card' },
    url ? h('img', { class: 'paste-thumb', src: url, alt: '' }) : h('div', { class: 'paste-thumb' }),
    h('div', { class: 'paste-info' }, name, meta, status, actions),
    iconButton('x', t('dismiss'), () => card.dismiss()));
  card.dismiss = () => {
    clearTimeout(close);
    if (url) URL.revokeObjectURL(url);
    card.remove();
  };
  // A card that needs nothing more goes by itself, unless it is being looked at.
  const arm = () => {
    clearTimeout(close);
    if (card.dataset.state !== 'done') return;
    close = setTimeout(() => (card.matches(':hover, :focus-within') ? arm() : card.dismiss()), DONE_MS);
  };
  // state: busy, done, warn or error. buttons: [key, action].
  card.say = (state, key, vars, buttons = []) => {
    said = [state, key, vars, buttons];
    card.dataset.state = state;
    status.textContent = t(key, typeof vars === 'function' ? vars() : vars);
    actions.replaceChildren(...buttons.map(([label, action]) => h('button', { type: 'button', class: 'btn', text: t(label), onclick: action })));
    arm();
  };
  card.relabel = () => said && card.say(...said);
  card.saved = (saved) => {
    name.textContent = saved.name;
    meta.textContent = [bytes(saved.size), saved.width && `${saved.width}×${saved.height}`].filter(Boolean).join(' · ');
  };
  stack.append(card);
  watch();
  return card;
}
onLang(() => { for (const stack of stacks.values()) for (const card of stack.children) card.relabel(); });

const CODES = {
  'pastes.tooLarge': 'paste_tooLarge', 'pastes.notImage': 'paste_notImage', 'pastes.notFound': 'paste_gone',
  'files.readOnly': 'paste_readOnly', 'files.disabled': 'paste_readOnly', 'session.notFound': 'paste_noSession',
};
// -> [string key, its values]; `other` frames anything without a sentence of its own.
function reason(error, other) {
  const code = error.data?.code || (error.status === 413 ? 'pastes.tooLarge' : null);
  if (error.status === 0 || navigator.onLine === false) return ['paste_offline', {}];
  if (CODES[code]) return [CODES[code], { maxMb: MAX_BYTES >> 20, ...error.data?.params }];
  return [other, { error: error.message }];
}
const framed = (error, key) => () => {
  const [inner, vars] = reason(error, null);
  return { error: inner ? t(inner, vars) : vars.error };
};

const actionsFor = (job, session) => [['paste_insert', () => insert(session, [job])], ['paste_copy', () => copyWithToast(job.saved.path)], ['paste_remove', () => remove(job, session)]];
const doneActions = (job, session) => actionsFor(job, session).slice(1);

async function remove(job, session) {
  try {
    await post('pastes/remove', { id: job.saved.id });
    job.card.say('warn', 'paste_removed');
  } catch (error) {
    job.card.say('error', 'paste_removeFailed', framed(error), doneActions(job, session));
  }
}

async function upload(job, session) {
  const { file, card } = job;
  // Only what is surely wrong is refused here; the server judges the bytes.
  if (file.type && !isImage(file)) return card.say('error', 'paste_notImage');
  if (file.size > MAX_BYTES) return card.say('error', 'paste_tooLarge', { maxMb: MAX_BYTES >> 20 });
  if (navigator.onLine === false) return card.say('error', 'paste_offline');
  card.say('busy', 'paste_uploading');
  try {
    // A file from a terminal's frame is that frame's Blob, which the client would send as JSON.
    job.saved = await post('pastes/upload', new Blob([file]), { query: { s: session }, timeout: 120000 });
    card.saved(job.saved);
  } catch (error) {
    const [key, vars] = reason(error, 'paste_failed');
    card.say('error', key, vars);
  }
}

async function insert(session, jobs) {
  for (const job of jobs) job.card.say('busy', 'paste_inserting');
  try {
    const answer = await post('pastes/insert', { s: session, ids: jobs.map((j) => j.saved.id) }, { timeout: 30000 });
    for (const job of jobs) {
      if (answer.inserted) job.card.say('done', 'paste_inserted', {}, doneActions(job, session));
      else job.card.say('warn', 'paste_blocked', {}, actionsFor(job, session));
    }
  } catch (error) {
    for (const job of jobs) job.card.say('error', 'paste_notInserted', framed(error), actionsFor(job, session));
  }
}

async function attach(session, files, frame) {
  const jobs = files.slice(0, MAX_AT_ONCE).map((file) => ({ file, card: addCard(frame, file) }));
  await Promise.all(jobs.map((job) => upload(job, session)));
  const saved = jobs.filter((job) => job.saved);
  if (saved.length) await insert(session, saved);
}

// ---- the terminal's own events ----
const carriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

function showDrop(frame) {
  if (drop?.frame !== frame) {
    drop?.el.remove();
    drop = { frame, el: h('div', { class: 'paste-drop' }, h('span', { text: t('paste_drop') })) };
    document.body.append(drop.el);
  }
  drop.until = Date.now() + 300; // dragover repeats for as long as the drag stays
  watch();
}

// Called for every document a terminal frame loads.
export function watchImagePaste({ win, frame, getSession }) {
  for (const old of terminals) if (old.frame === frame || !old.frame.isConnected) terminals.delete(old);
  terminals.add({ frame, getSession });
  const doc = win.document;
  // Capture on the document: ahead of xterm, which would paste nothing, and of ttyd.
  const on = (type, fn) => doc.addEventListener(type, fn, true);
  const ours = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  on('paste', (e) => {
    const files = e.clipboardData && filesToTake(filesOf(e.clipboardData), e.clipboardData.getData('text/plain'));
    if (!files) return;
    ours(e);
    attach(getSession(), files, frame);
  });
  const over = (e) => {
    if (!carriesFiles(e)) return;
    ours(e);
    e.dataTransfer.dropEffect = 'copy';
    showDrop(frame);
  };
  on('dragenter', over);
  on('dragover', over);
  on('drop', (e) => {
    if (!carriesFiles(e)) return;
    ours(e); // or the frame would navigate to the dropped file
    if (drop) drop.until = 0;
    const files = filesOf(e.dataTransfer);
    if (!files.length) return;
    win.focus();
    win.term?.focus?.();
    attach(getSession(), files, frame);
  });
}

// ---- the menu entry: a file picker, the way in on a phone ----
function pick(session) {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', multiple: true, class: 'paste-input' });
  input.addEventListener('change', () => {
    if (input.files.length) attach(session, [...input.files], frameOf(session));
    input.remove();
  });
  input.addEventListener('cancel', () => input.remove());
  document.body.append(input);
  input.click();
}

function registerIcon() {
  const sprite = document.getElementById('i-blank')?.parentNode;
  if (!sprite || document.getElementById('i-paperclip')) return;
  const NS = 'http://www.w3.org/2000/svg';
  const symbol = document.createElementNS(NS, 'symbol');
  symbol.id = 'i-paperclip';
  symbol.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 7');
  symbol.append(path);
  sprite.append(symbol);
}

export function attachItem(session) {
  registerIcon();
  return { label: t('paste_attach'), icon: 'paperclip', action: () => pick(session) };
}
