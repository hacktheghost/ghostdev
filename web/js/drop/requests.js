// Files agents ask for (`ghostdev files request`) and files they offer: the cards over their
// terminal, in the chat and in Ghost, and the dialog that answers. What an agent wrote is only
// ever put in as text. docs/files-drop.md.
import { h, icon, iconButton, setText } from '../core/dom.js';
import { apiUrl, post } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { canReveal, download, reveal } from '../core/external.js';
import { bytes, span } from '../core/format.js';
import { subscribe } from '../core/live.js';
import { atLeast } from '../core/role.js';
import * as store from '../core/store.js';
import { lang, onLang, t } from '../i18n/index.js';
import { fail, toast } from '../ui/toast.js';
import { createDialog, dialogHead, openDialog } from '../ui/dialog.js';
import { agentMark } from '../agents/index.js';
import { machineName, machineOf, machines, onMachines } from '../machines/index.js';
import { coarsePointer } from '../terminal/keybar.js';
import { accepts, isImage, pastedItems, filesOf, problem, topCount } from './files.js';
import { Cancelled, createUpload } from './transport.js';
import { agentName, clip, dropZone, during, frameOf, limitText, limits, pickFiles, progressText, readServer, sayError, setClaim, stackAt } from './index.js';

const events = createEmitter();
export const onRequests = (fn) => events.on('change', fn);
const lists = new Map(); // machine id ('' for this one) -> { requests, offers }

const every = (what) => [...lists.values()].flatMap((l) => l[what]).filter((x) => x.expires === undefined || x.expires > Date.now());
export const requests = () => every('requests');
export const offers = () => every('offers');
export const requestsOf = (session) => requests().filter((r) => r.session === session);
export const offersOf = (session) => offers().filter((o) => o.session === session);

async function read(machine) {
  if (!atLeast('editor')) return; // not a Viewer's to answer
  try {
    const { requests: asked, offers: offered } = await readServer(machine ? { machine } : undefined);
    lists.set(machine, { requests: asked || [], offers: offered || [] });
  } catch (e) {
    if (e.status === 0) return; // kept: the connection comes back
    lists.delete(machine);      // a server without this feature, or a machine that is gone
  }
  events.emit('change');
}
const readAll = () => { read(''); for (const m of machines()) if (m.state === 'online') read(m.id); };

// ---- words ---------------------------------------------------------------------

const whereOf = (session, workspaceId) => [machineName(session), store.workspace(workspaceId)?.name].filter(Boolean).join(' · ');
const listed = (items) => new Intl.ListFormat(lang(), { type: 'disjunction' }).format(items);
/** ".csv or images, at most 2 files": what the agent said it can use. */
export function wantedText(r) {
  const kinds = r.accept.map((rule) => ({ 'image/*': t('drop_kindImages'), 'audio/*': t('drop_kindAudio'), 'video/*': t('drop_kindVideo'), 'text/*': t('drop_kindText') })[rule] || rule);
  return [kinds.length ? t('drop_wants', { kinds: listed(kinds) }) : t('drop_wantsAny'), r.max ? t(r.max === 1 ? 'drop_max1' : 'drop_max', { n: r.max }) : ''].filter(Boolean).join(' · ');
}

// ---- cards -----------------------------------------------------------------------

function requestCard(r) {
  const el = h('section', { class: 'dr-ask', 'data-request': r.id, 'aria-label': t('drop_asks', { agent: agentName(r.session) }) },
    h('div', { class: 'dr-ask-head' }, agentMark(store.session(r.session)?.agent, 'small'),
      h('div', { class: 'dr-ask-title' }, h('strong', { text: t(r.optional ? 'drop_asksOptional' : 'drop_asks', { agent: agentName(r.session) }) }), h('bdi', { class: 'dr-where', text: whereOf(r.session, r.workspaceId) }))),
    h('p', { class: 'dr-what', dir: 'auto', text: r.what }),
    h('p', { class: 'dr-meta', text: wantedText(r) }),
    h('div', { class: 'dr-actions' },
      h('button', { type: 'button', class: 'btn primary', onclick: () => answer(r.id) }, icon(clip()), h('span', { text: t('drop_give') })),
      h('button', { type: 'button', class: 'btn', text: t('drop_decline'), onclick: () => answer(r.id, { declining: true }) })));
  dropZone(el, () => ({ text: () => t('drop_overRequest', { to: agentName(r.session) }), note: limitText, take: (items) => answer(r.id, { items }) }));
  return el;
}

function offerCard(o) {
  const save = (n) => download(apiUrl('drops/offer', { id: o.id, n }), o.files[n].name);
  const local = canReveal() && !machineOf(o.session);
  return h('section', { class: 'dr-ask is-offer', 'data-offer': o.id, 'aria-label': t('drop_offers', { agent: agentName(o.session) }) },
    h('div', { class: 'dr-ask-head' }, agentMark(store.session(o.session)?.agent, 'small'),
      h('div', { class: 'dr-ask-title' }, h('strong', { text: t('drop_offers', { agent: agentName(o.session) }) }), h('bdi', { class: 'dr-where', text: whereOf(o.session, o.workspaceId) })),
      iconButton('x', t('dismiss'), () => post('drops/offer/dismiss', { id: o.id }).catch(fail))),
    o.note ? h('p', { class: 'dr-what', dir: 'auto', text: o.note }) : null,
    h('ul', { class: 'dr-files' }, o.files.map((f, n) => h('li', {}, h('bdi', { class: 'dr-name', text: f.name }), h('span', { class: 'dr-meta', text: bytes(f.size) }),
      local ? iconButton('folder', t('revealFile') + ': ' + f.name, () => reveal('drops/reveal', { offer: o.id, n })) : null,
      h('button', { type: 'button', class: 'btn', 'aria-label': t('drop_downloadName', { name: f.name }), onclick: () => save(n) }, icon('download'), h('span', { text: t('download') }))))));
}

/** The cards of one session, or of all of them, kept up to date: { el, render(), stop() }. */
export function cardList({ session, limit = 3, cls = '' } = {}) {
  const el = h('div', { class: ('dr-asks ' + cls).trim(), hidden: true });
  let sig = '';
  function render() {
    const asked = session ? requestsOf(session) : requests(), offered = session ? offersOf(session) : offers();
    const next = [lang(), ...asked.map((r) => r.id + agentName(r.session) + whereOf(r.session, r.workspaceId)), ...offered.map((o) => o.id)].join('|');
    if (sig === next) return;
    sig = next;
    const more = asked.length + offered.length - limit;
    el.replaceChildren(...[...asked.map(requestCard), ...offered.map(offerCard)].slice(0, limit), ...(more > 0 ? [h('button', { type: 'button', class: 'btn', text: t('drop_more', { n: more }), onclick: () => openAll() })] : []));
    el.hidden = !asked.length && !offered.length;
  }
  const offs = [onRequests(render), onLang(render), store.on('agents', render), store.on('workspaces', render), store.on('sessions', render)];
  render();
  return { el, render, stop() { for (const off of offs) off(); } };
}

// Over a terminal that shows itself (its chat has its own list).
const floating = new Map(); // session -> { list, frame }
function float() {
  const want = new Set([...requests(), ...offers()].map((x) => x.session));
  for (const [session, f] of floating) if (!want.has(session) || frameOf(session) !== f.frame) { f.list.stop(); f.list.el.remove(); floating.delete(session); }
  for (const session of want) {
    const frame = frameOf(session);
    if (!frame || floating.has(session)) continue;
    const list = cardList({ session, limit: 2 });
    floating.set(session, { list, frame });
    stackAt(frame).prepend(list.el);
  }
}

// ---- the dialog ---------------------------------------------------------------------

let current = null; // { id, add(items), close() }

function titled(title, body) {
  const dialog = createDialog('modal dr-dialog');
  dialog.append(dialogHead(title, dialog, 'dr-title'), body);
  dialog.setAttribute('aria-labelledby', 'dr-title');
  return dialog;
}

/** Answer a request: with files already at hand (dropped on its card), or by declining. */
export function answer(id, { items = [], declining = false } = {}) {
  const r = requests().find((x) => x.id === id);
  if (!r) { toast(t('drop_e_decided'), 'error'); return; }
  if (current?.id === id) { current.add(items); return; }
  current?.close();
  const agent = agentName(r.session);
  let staged = [];
  let upload = null;
  let busy = false;
  let settled = false;  // answered here: that it is not open any more is no news
  let override = false; // the server found, in the bytes, what the names did not say

  const list = h('ul', { class: 'dr-files dr-staged' });
  const status = h('p', { class: 'dr-status', role: 'status' });
  const bar = h('progress', { max: '100', value: '0', hidden: true, 'aria-label': t('drop_send') });
  const choose = () => pickFiles({ accept: coarsePointer.matches ? '' : r.accept.join(','), multiple: r.max !== 1 }, add);
  const zone = h('button', { type: 'button', class: 'dr-zone', onclick: choose }, icon(clip()), h('strong', { text: t(coarsePointer.matches ? 'drop_zoneTouch' : 'drop_zone') }), h('span', { text: wantedText(r) }), h('span', { text: limitText() }));
  const photo = coarsePointer.matches && (!r.accept.length || r.accept.some((a) => /^image\/|^\.(jpe?g|png|heic|webp)$/.test(a)))
    ? h('button', { type: 'button', class: 'btn', text: t('drop_photo'), onclick: () => pickFiles({ accept: 'image/*', camera: true }, add) }) : null;
  const paste = navigator.clipboard?.read ? h('button', { type: 'button', class: 'btn', text: t('drop_paste'), onclick: () => pasteFiles() }) : null;
  const note = h('textarea', { rows: '2', maxlength: '2000', placeholder: t('drop_notePlaceholder'), 'aria-label': t('drop_note') });
  const send = h('button', { type: 'submit', class: 'btn primary' });
  const later = h('button', { type: 'button', class: 'btn', text: t('drop_later'), onclick: () => dialog.close() });
  const no = h('button', { type: 'button', class: 'btn danger', text: t('drop_decline'), onclick: () => setDeclining(true) });
  const back = h('button', { type: 'button', class: 'btn', text: t('drop_back'), onclick: () => setDeclining(false) });
  const giving = h('div', { class: 'dr-giving' }, zone, photo || paste ? h('div', { class: 'dr-ways' }, photo, paste) : null, list);
  const fine = h('p', { class: 'dr-fine', text: t('drop_fine', { folder: limits.folder, time: span(r.expires - Date.now()) }) });
  const form = h('form', { class: 'dr-form' },
    h('div', { class: 'dr-ask-head' }, agentMark(store.session(r.session)?.agent, 'small'), h('div', { class: 'dr-ask-title' }, h('strong', { text: agent }), h('bdi', { class: 'dr-where', text: whereOf(r.session, r.workspaceId) }))),
    h('blockquote', { class: 'dr-what', dir: 'auto', text: r.what }),
    giving, note, status, bar,
    fine,
    h('div', { class: 'ask-actions dr-buttons' }, no, back, later, send));
  const dialog = titled(t('drop_dialogTitle', { agent }), form);

  const wrong = () => staged.filter((item) => !accepts(r.accept, item));
  const over = () => r.max !== null && topCount(staged) > r.max;
  function say(state, text) { status.dataset.state = state; setText(status, text); }
  function paint() {
    const bad = new Set(wrong());
    list.replaceChildren(...staged.map((item) => {
      const thumb = isImage(item.file) && item.file.size < 20 * 1048576 ? (item.url ||= URL.createObjectURL(item.file)) : null;
      return h('li', { class: bad.has(item) ? 'is-odd' : '' }, thumb ? h('img', { class: 'dr-thumb', src: thumb, alt: '' }) : h('span', { class: 'dr-thumb' }, icon('file')),
        h('span', { class: 'dr-info' }, h('bdi', { class: 'dr-name', text: item.path }), h('span', { class: 'dr-meta', text: [bytes(item.file.size), bad.has(item) && t('drop_notAsked')].filter(Boolean).join(' · ') })),
        busy ? null : iconButton('x', t('drop_takeOut', { name: item.path }), () => { staged = staged.filter((x) => x !== item); fresh(); zone.focus(); }));
    }));
    const odd = override || bad.size > 0 || over();
    setText(send, declining ? t('drop_declineSend') : odd ? t('drop_sendAnyway') : staged.length > 1 ? t('drop_sendN', { n: staged.length }) : t('drop_send'));
    send.className = 'btn ' + (declining ? 'danger' : 'primary');
    send.disabled = busy || (!declining && !staged.length);
    giving.hidden = fine.hidden = declining;
    zone.disabled = busy;
    no.hidden = declining || busy;
    back.hidden = !declining;
    setText(later, busy ? t('cancel') : t('drop_later'));
    note.placeholder = t(declining ? 'drop_reasonPlaceholder' : 'drop_notePlaceholder');
    note.setAttribute('aria-label', t(declining ? 'drop_reason' : 'drop_note'));
    if (!busy && !override) say('warn', declining ? '' : bad.size ? t('drop_oddKind', { names: [...bad].slice(0, 3).map((i) => i.path).join(', ') }) : over() ? t('drop_oddCount', { n: r.max }) : '');
  }
  // Other files: what was sent of the last ones is not wanted any more.
  function fresh() { upload?.cancel(); upload = null; override = false; paint(); }
  function add(more) {
    if (!more.length || busy) return;
    declining = false;
    const next = [...staged, ...more];
    const p = problem(next, limits, bytes);
    if (p) { paint(); say('error', t(p.key, p.vars)); return; }
    staged = next;
    fresh();
    send.focus();
  }
  function setDeclining(on) { declining = on; paint(); note.focus(); }
  async function pasteFiles() {
    try {
      const out = [];
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((x) => x.startsWith('image/')) || item.types.find((x) => x !== 'text/plain' && x !== 'text/html');
        if (type) { const blob = await item.getType(type); out.push(new File([blob], 'image.png', { type })); }
      }
      if (out.length) add(pastedItems(out)); else say('error', t('drop_nothingPasted'));
    } catch (e) { say('error', t('drop_nothingPasted')); }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    if (declining) {
      settled = true;
      try { await post('drops/decline', { request: r.id, reason: note.value.trim() }); done(t('drop_declined', { agent })); } catch (err) { settled = false; say('error', sayError(err)); }
      return;
    }
    const anyway = override || wrong().length > 0 || over();
    busy = true;
    paint();
    bar.hidden = false;
    say('busy', t('drop_starting'));
    try {
      upload ||= createUpload({ request: r.id }, staged, (p) => { bar.value = p.total ? (p.sent / p.total) * 100 : 100; if (busy) say('busy', progressText(p)); });
      const mine = upload;
      await during(async () => { await mine.run(); await mine.finish({ note: note.value.trim(), anyway }); });
      upload = null;
      settled = true;
      busy = false;
      done(t(staged.length === 1 ? 'drop_given1' : 'drop_given', { n: staged.length, agent }));
    } catch (err) {
      busy = false;
      bar.hidden = true;
      if (err instanceof Cancelled) { upload = null; paint(); return; }
      const code = err.data?.code;
      override = code === 'drops.notAccepted' || code === 'drops.moreThanAsked';
      if (!override && err.status !== 0) { upload?.cancel(); upload = null; }
      paint();
      say(override ? 'warn' : 'error', code === 'drops.notAccepted' ? t('drop_oddKind', { names: err.data.params.names }) : code === 'drops.moreThanAsked' ? t('drop_oddCount', { n: r.max }) : sayError(err));
    }
  });
  later.addEventListener('click', (e) => { if (busy) { e.stopImmediatePropagation(); upload?.cancel(); } }, true);
  dialog.addEventListener('paste', (e) => {
    const files = e.clipboardData && filesOf(e.clipboardData);
    if (!files?.length || (e.target === note && e.clipboardData.getData('text/plain'))) return;
    e.preventDefault();
    add(pastedItems(files));
  });
  dropZone(dialog, () => (busy ? null : { area: zone.offsetParent ? zone : dialog, text: () => t('drop_overRequest', { to: agent }), note: limitText, take: add }));

  function done(text) { dialog.close(); toast(text); read(machineOf(r.session) || ''); }
  const off = onRequests(() => { if (!busy && !settled && !requests().some((x) => x.id === id)) { dialog.close(); toast(t('drop_e_decided')); } });
  dialog.addEventListener('close', () => {
    off();
    upload?.cancel();
    for (const item of staged) if (item.url) URL.revokeObjectURL(item.url);
    if (current?.id === id) current = null;
  });
  current = { id, add, close: () => dialog.close() };
  paint();
  openDialog(dialog);
  if (declining) note.focus(); else zone.focus();
  add(items);
}

/** Everything agents ask for and offer, in one dialog. */
export function openAll() {
  const list = cardList({ limit: 50 });
  const dialog = titled(t('drop_all'), h('div', { class: 'dr-form' }, list.el, h('p', { class: 'muted dr-none', text: t('drop_none') })));
  dialog.addEventListener('close', () => list.stop());
  openDialog(dialog);
}

// ---- start ------------------------------------------------------------------------------

export function init({ onRendered }) {
  // A drop on a session that is waiting for files answers it. An optional one, for as long
  // as the agent is likely to wait: later, files are meant for the prompt.
  setClaim((session) => {
    const r = requestsOf(session).find((x) => !x.optional || Date.now() - x.askedAt < 10 * 60000);
    return r ? (items) => { answer(r.id, { items }); return true; } : null;
  });
  onRequests(float);
  onRendered(float);
  subscribe('drops', (d) => (d?.ws ? read(machineOf(d.ws) || '') : readAll()));
  store.on('online', () => { if (store.data.online) readAll(); });
  const online = new Set();
  onMachines(() => { for (const m of machines()) { if (m.state === 'online' && !online.has(m.id)) { online.add(m.id); read(m.id); } else if (m.state !== 'online' && online.delete(m.id)) { lists.delete(m.id); events.emit('change'); } } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) readAll(); });
  readAll();
}
