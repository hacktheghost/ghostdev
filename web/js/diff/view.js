// The diff viewer: file header, the diff body (or the binary, image, conflict, too-large and
// empty states), hunk actions, review notes and keyboard navigation. Used as a tab in the pane
// area, inside a wide panel, and as the second step on narrow screens.

import { copyText, formatBytes, h, icon, iconButton, isShown, openModal, setLabel } from './dom.js';
import { firstVisibleRecord, recordKeys, renderBody } from './body.js';
import { createAnnotator } from './annotate.js';
import {
  CONTEXT, cleanLine, conflictRegions, contextFromFullDiff, countChanges, digits, findGaps, markPairs, oneSided,
  widestColumns,
} from './model.js';
import { langOf } from './highlight.js';
import { createMergeView } from './merge.js';
import { failureText, readFailure } from './failures.js';
import { errorText } from './store.js';
import { baseName, dirName, renameLabel, statusLetter } from './tree.js';

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' };
const RENDER_PREFS = new Set(['layout', 'wrap', 'syntax', 'svgPicture']);
const WHOLE_FILE = 100_000;
const COLOUR_LINES = 6000;
const BIG_EVERY_MS = 5000; // how often a huge diff is re-read while the file keeps changing
const FORCED_EVERY_MS = 30_000; // and one that was loaded despite its size
const NARROW = 620; // below this width two sides cannot be read
const TINY = 520; // and long lines wrap, as on a phone
const PARTS = ['unstaged', 'staged', 'untracked'];

// Hunk ids are content hashes, so they stand in for the lines when comparing two answers.
const signatureOf = (data) => JSON.stringify(data.hunks ? { ...data, hunks: data.hunks.map((x) => x.header + ' ' + x.id) } : data);
// A submodule or a change of file type moves as a whole: the server refuses parts of it.
const wholeOnly = (data) => !!data.submodule || (!!data.oldMode && !!data.newMode && data.oldMode.slice(0, 3) !== data.newMode.slice(0, 3));

export function createDiffView(container, store, options = {}) {
  const { follow = true, onBack = null, onPopOut = null, isMobile = () => false } = options;
  let fixed = options.target || null;
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const coarse = () => window.matchMedia('(pointer: coarse)').matches;

  let seq = 0;
  let shown = null; // what is drawn: { target, data, sig, model }
  let pending = null;
  let body = null;
  let plainFile = false; // too large to diff: show the current file instead
  let wholeFile = false;
  let forced = false; // "load anyway" was chosen for this file
  let refusal = null; // why an action was refused: it outlives the redraw that follows
  let narrow = false; // the container, whatever the device
  let tiny = false;
  let urls = [];
  let linesOf = null; // the path of an SVG shown as text because of a note, whatever the choice is
  let drawing = 0; // goes up whenever what is drawn is taken down, and its object URLs with it
  let dead = false;
  let merge = null; // the conflicted file on screen: { path, info, sig, picks, markers }
  let mergeSeq = 0;
  const unifiedOnly = () => isMobile() || narrow;

  // ---- header ----
  const back = onBack ? h('button', { type: 'button', class: 'df-back', onclick: onBack }, icon('left'), h('span', { text: tr('df_back') })) : null;
  const badge = h('span', { class: 'ch-badge', role: 'img' });
  const dirEl = h('span', { class: 'df-dir' });
  const nameEl = h('span', { class: 'df-name' });
  const pathEl = h('h2', { class: 'df-path' }, dirEl, nameEl);
  const copy = iconButton('copy', tr('git_copyPath'), () => copyPath(), 'df-copy');
  const chips = h('span', { class: 'df-chips' });
  const addEl = h('span', { class: 'ch-add' });
  const delEl = h('span', { class: 'ch-del' });
  const stats = h('span', { class: 'df-stats' }, addEl, delEl);
  const prev = iconButton('up', tr('df_prevFile') + ' (k)', () => nav(-1));
  const next = iconButton('down', tr('df_nextFile') + ' (j)', () => nav(1));
  const position = h('span', { class: 'df-pos' });
  const navBox = h('span', { class: 'df-nav' }, prev, position, next);
  const stageBtn = h('button', { type: 'button', class: 'btn df-stage', onclick: () => stageFile() });
  const unifiedBtn = h('button', { type: 'button', class: 'ch-seg-btn', text: tr('df_unified'), title: tr('df_unified') + ' (u)', onclick: () => store.prefs.set('layout', 'unified') });
  const splitBtn = h('button', { type: 'button', class: 'ch-seg-btn', text: tr('df_split'), title: tr('df_split') + ' (s)', onclick: () => store.prefs.set('layout', 'split') });
  const layoutBox = h('span', { class: 'ch-seg df-layout', role: 'group', 'aria-label': tr('df_viewMode') }, unifiedBtn, splitBtn);
  const wrapBtn = h('button', { type: 'button', class: 'btn toggle df-wrapbtn', text: tr('df_wrapShort'), title: tr('df_wrap') + ' (w)', onclick: () => toggleWrap() });
  const pictureBtn = h('button', { type: 'button', class: 'btn toggle df-picturebtn', hidden: true, text: tr('df_picture'), title: tr('df_pictureHint'), onclick: () => showPicture(!shown?.picture) });
  const more = iconButton('dots', tr('df_options'), () => openOptions(), 'df-more-btn');
  const head = h('header', { class: 'df-head' },
    h('div', { class: 'df-file' }, back, badge, pathEl, copy, chips, stats),
    h('div', { class: 'df-tools' }, navBox, stageBtn, pictureBtn, layoutBox, wrapBtn, more));

  const banner = h('div', { class: 'df-banner', role: 'status', hidden: true });
  const forcedNote = h('p', { class: 'df-note', hidden: true, text: tr('df_forcedNote') });
  const unplaced = h('div', { class: 'df-unplaced', hidden: true });
  const scroll = h('div', { class: 'df-scroll', tabindex: '0', role: 'region' });
  const foot = h('div', { class: 'df-foot', hidden: true });
  const root = h('div', { class: 'df' }, head, banner, forcedNote, unplaced, scroll, foot);
  container.append(root);

  const annotator = createAnnotator({
    store,
    t: (key) => store.ctx.t(key),
    scroller: scroll,
    unplacedHost: unplaced,
    isTouch: coarse,
    lineActions: (records) => lineActions(records),
    onClose: () => settle(),
  });

  const target = () => (follow ? store.state.current : fixed);
  const wrapped = () => store.prefs.get('wrap') ?? (isMobile() || tiny);
  const toggleWrap = () => store.prefs.set('wrap', !wrapped());

  // ---- loading ----
  const contextUsed = () => (wholeFile ? WHOLE_FILE : CONTEXT);

  async function fetchData(tgt, { fresh = false } = {}) {
    if (plainFile) return { plain: true, text: await (await store.file(tgt.path, refs(tgt).after)).text() };
    if (tgt.scope === 'conflict') return conflictData(tgt);
    const data = await store.diff(tgt, { context: contextUsed(), ignoreSpace: store.prefs.get('hideWs'), fresh, force: forced });
    // It became unmerged under an ordinary diff: there is nothing two-sided left to act on.
    return data.conflicted ? conflictData(tgt) : data;
  }

  // A conflicted file is shown as it is, markers included; a side that removed it leaves nothing.
  async function conflictData(tgt) {
    try {
      return { conflict: true, text: await (await store.file(tgt.path)).text() };
    } catch (e) {
      if (e.status !== 404) throw e;
      return { unmerged: true };
    }
  }

  const unmerged = (tgt, data) => tgt.scope === 'conflict' || !!(data?.conflict || data?.unmerged);
  // What is on screen, but only if it belongs to that file: while another loads it does not.
  const dataOf = (tgt) => (shown && tgt && store.sameTarget(shown.target, tgt) ? shown.data : undefined);
  const isBig = () => (shown?.data?.hunks || []).reduce((n, hunk) => n + hunk.lines.length, 0) > 4000;

  let fetching = 0; // the load still waiting for the server
  let again = false; // something changed while it was waiting
  let later = null;
  let loadedAt = 0;

  // A background refresh. Commits never change, a huge diff is not re-read more than every few
  // seconds (much less often one loaded by force), and a slow read is not overtaken by the next
  // event (it would never finish).
  function refreshDiff() {
    const tgt = target();
    if (!tgt || tgt.scope.startsWith('commit:') || later) return;
    if (fetching) { again = true; return; }
    const wait = isBig() ? loadedAt + (forced ? FORCED_EVERY_MS : BIG_EVERY_MS) - Date.now() : 0;
    if (wait > 0) later = setTimeout(() => { later = null; refreshDiff(); }, wait);
    else load('refresh');
  }

  // Text selected to be copied also holds the redraw, or it would vanish under the pointer.
  const selecting = () => {
    const selection = window.getSelection();
    return !!selection && !selection.isCollapsed && scroll.contains(selection.anchorNode);
  };
  let settleTimer = null;
  function onSelection() {
    if (!pending?.forText || selecting()) return;
    clearTimeout(settleTimer);
    // A click that starts a note also collapses the selection: then wait for the note.
    settleTimer = setTimeout(() => { if (pending && !selecting() && !annotator.isEditing()) settle(); }, 300);
  }
  document.addEventListener('selectionchange', onSelection);

  // The note or the selection is finished: catch up with what happened meanwhile.
  function settle() {
    const p = pending;
    pending = null;
    if (p && store.sameTarget(p.tgt, target())) render(p.tgt, p.data, p.sig, { keep: true });
    store.release();
  }

  async function load(reason = 'select', options = {}) {
    const tgt = target();
    const token = ++seq;
    if (!tgt) {
      shown = null;
      pending = null;
      teardownBody();
      updateHeader(null);
      showState(tr('df_empty'));
      updateFoot();
      return;
    }
    const same = !!shown && store.sameTarget(shown.target, tgt);
    if (!same) {
      plainFile = false;
      wholeFile = false;
      forced = false;
      if (refusal && refusal.path !== tgt.path) refusal = null;
      pending = null;
      updateHeader(tgt);
      // What is still on screen belongs to the previous file: its buttons must not work.
      setStale(true);
      hideBanner();
      forcedNote.hidden = true;
    } else if (stale) setStale(false); // back to the file on screen before the other one arrived
    const spinner = same ? null : setTimeout(() => {
      if (token !== seq) return;
      shown = null; // nothing of the previous file is left to redraw, or to come back to
      teardownBody();
      showState(tr('df_loading'), [], { busy: true });
    }, 250);
    let data;
    fetching = token;
    loadedAt = Date.now();
    try {
      data = await fetchData(tgt, options);
    } catch (e) {
      clearTimeout(spinner);
      if (token !== seq || dead || (same && reason === 'refresh')) return;
      shown = null;
      teardownBody();
      showState(failureText(readFailure('diff', e), tr), [h('button', { type: 'button', class: 'btn', text: tr('git_retry'), onclick: () => load('select') })], { error: true });
      return;
    } finally {
      if (fetching === token) {
        fetching = 0;
        if (again) { again = false; setTimeout(refreshDiff, 0); }
      }
    }
    clearTimeout(spinner);
    if (token !== seq || dead) return;
    // The options are part of it: the same lines read with whitespace hidden offer other actions.
    const sig = signatureOf(data) + (wholeFile ? ':whole' : '') + (forced ? ':forced' : '') + (store.prefs.get('hideWs') ? ':w' : '');
    if (same && sig === shown.sig) {
      // The list may have changed around an unchanged file.
      updateHeader(tgt, shown.data);
      return;
    }
    // Never pull the lines out from under someone who is writing a note.
    const forText = selecting();
    if (same && reason === 'refresh' && (forText || annotator.hasText())) {
      pending = { tgt, data, sig, forText };
      showBanner(tr('df_changedUnder'), tr('df_reload'), () => {
        const p = pending;
        pending = null;
        if (p) render(p.tgt, p.data, p.sig, { keep: true });
      });
      return;
    }
    render(tgt, data, sig, { keep: same });
  }

  // Same file, different view of it. (Forgetting `shown` instead would reset that very choice.)
  function reload() {
    if (shown) shown.sig = null;
    load('select');
  }

  // The same content laid out again. Not while another file is loading: the lines on screen are
  // the previous one's, and the load draws the new one the new way.
  function redraw() {
    if (dataOf(target())) render(shown.target, shown.data, shown.sig, { keep: true });
  }

  // ---- rendering ----
  function teardownBody() {
    annotator.detach();
    body?.destroy();
    body = null;
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
    drawing += 1;
  }

  const lineOf = (record) => record.line || record.right || record.left;

  function captureAnchor() {
    if (!body?.records.length) return null;
    const record = firstVisibleRecord(scroll, body.records);
    if (!record?.els) return null;
    const line = lineOf(record);
    return { keys: recordKeys(record), text: line.text, number: line.new ?? line.old, offset: record.els[0].getBoundingClientRect().top - scroll.getBoundingClientRect().top, left: scroll.scrollLeft };
  }

  // The same text nearest to where it was: line numbers shift when lines above change.
  function restoreAnchor(anchor) {
    const far = (r) => Math.abs((lineOf(r).new ?? lineOf(r).old) - anchor.number);
    const same = body.records.filter((r) => lineOf(r).text === anchor.text);
    const record = same.length ? same.reduce((a, b) => (far(b) < far(a) ? b : a))
      : body.records.find((r) => recordKeys(r).some((k) => anchor.keys.includes(k)));
    if (!record) return;
    body.ensureView(record);
    scroll.scrollTop += record.els[0].getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
    scroll.scrollLeft = anchor.left;
  }

  // Old content stays visible but dead until the new one is in. The scroller itself keeps the
  // focus, so moving through files with the keyboard is never interrupted.
  let stale = false;
  function setStale(on) {
    stale = on;
    if (on && document.activeElement !== scroll && scroll.contains(document.activeElement)) scroll.focus({ preventScroll: true });
    for (const child of scroll.children) child.inert = on;
    scroll.classList.toggle('df-stale', on);
  }

  function render(tgt, data, sig, { keep }) {
    const held = scroll.contains(document.activeElement);
    setStale(false);
    const anchor = keep ? captureAnchor() : null;
    const opened = keep ? body?.opened() : null;
    teardownBody();
    hideBanner();
    unplaced.hidden = true;
    unplaced.replaceChildren();
    shown = { target: tgt, data, sig };
    updateHeader(tgt, data);
    scroll.classList.remove('df-scroll-state');
    root.classList.toggle('ch-palette-blue', store.prefs.get('palette') === 'blue');
    const svg = isDrawing(tgt, data);
    // A review note is about lines: showing one shows them, for that file.
    if (svg && store.state.reveal) linesOf = tgt.path;
    const picture = svg && store.prefs.get('svgPicture') && linesOf !== tgt.path;
    pictureBtn.hidden = !svg;
    pictureBtn.setAttribute('aria-pressed', String(picture));
    shown.picture = picture;
    if (data.unmerged) renderUnmerged(tgt);
    else if (data.conflict) renderConflict(tgt, data, anchor);
    else if (data.plain) renderPlain(tgt, data, anchor);
    else if (data.binary) renderBinary(tgt, data);
    else if (data.tooLarge) renderTooLarge(tgt, data);
    else if (picture) renderPicture(tgt, data);
    else if (!data.hunks?.length) renderNothing(tgt, data);
    else renderHunks(tgt, data, anchor, opened);
    forcedNote.hidden = !(forced && data.hunks?.length && PARTS.includes(tgt.scope));
    if (refusal?.path === tgt.path) showBanner(refusal.text, refusal.action, refusal.run);
    updateFoot();
    updateBusy();
    revealPending();
    // The button that was pressed went with the old lines: the keys stay with the diff.
    if (held && document.activeElement === document.body) scroll.focus({ preventScroll: true });
  }

  // A selection that could not survive a redraw is said, not silently dropped.
  function reportLost(lost) {
    if (lost) showBanner(tr(lost === 'note' ? 'df_noteMoved' : 'df_selectionDropped'), tr('git_dismiss'), hideBanner);
  }

  // A note chosen in the panel's list is shown once its file is on screen.
  function revealPending() {
    const id = store.state.reveal;
    if (id && shown?.picture) redraw();
    if (!id || !body) return;
    if (annotator.reveal(id)) store.state.reveal = null;
  }

  function buildModel(data, tgt) {
    const hunks = data.hunks.map((hunk, index) => ({ ...hunk, index, lines: hunk.lines.map(cleanLine) }));
    for (const hunk of hunks) markPairs(hunk.lines);
    const whole = wholeFile || ['added', 'deleted', 'untracked'].includes(tgt.kind);
    return {
      hunks,
      gaps: findGaps(hunks, { whole }),
      digits: digits(hunks),
      cols: widestColumns(hunks),
      oneSided: oneSided(hunks),
      counts: countChanges(hunks),
      lines: hunks.reduce((n, hunk) => n + hunk.lines.length, 0),
      crlf: hunks.some((hunk) => hunk.lines.some((l) => l.cr)),
    };
  }

  function bodyOptions(tgt, model) {
    const layout = unifiedOnly() || model.oneSided ? 'unified' : store.prefs.get('layout');
    return {
      layout,
      wrap: wrapped(),
      // Colour would double the elements of a huge diff and make it sluggish on phones.
      syntax: store.prefs.get('syntax') && model.lines <= COLOUR_LINES,
      words: true,
      lang: langOf(tgt.path),
      t: (key) => store.ctx.t(key),
      label: tr('df_label', { path: tgt.path }),
      hunkActions: (hunk) => hunkActions(tgt, hunk),
      decorate: annotator.decorate,
      // The whole of a long file can be over the limits that its changes are under.
      context: () => store.diff(tgt, { context: WHOLE_FILE, ignoreSpace: store.prefs.get('hideWs'), force: true }).then(contextFromFullDiff),
      onExpandError: () => store.ctx.ui.toast(tr('df_expandFailed'), 'error'),
      onExpanded: (records) => annotator.addLines(records.flatMap((r) => (r.line ? [r.line] : [r.left, r.right].filter(Boolean)))),
    };
  }

  function renderHunks(tgt, data, anchor, opened) {
    const model = buildModel(data, tgt);
    shown.model = model;
    addEl.textContent = '+' + model.counts.add;
    delEl.textContent = '−' + model.counts.del;
    updateLayoutButtons(model);
    updateChips(tgt, data, model);
    annotator.prepare(tgt, model.hunks.flatMap((hunk) => hunk.lines), model.hunks);
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
    body = renderBody(scroll, model, bodyOptions(tgt, model));
    const reopen = !!opened?.length;
    reportLost(annotator.attach(body, { final: !reopen }));
    if (anchor) restoreAnchor(anchor);
    if (!reopen) return;
    const mine = body;
    mine.open(opened).then(() => {
      if (dead || body !== mine) return;
      reportLost(annotator.restore());
      if (anchor) restoreAnchor(anchor);
    });
  }

  // A file shown as it is (conflicted, or too large to diff): one column of numbered lines.
  function renderText(tgt, text, kinds, anchor) {
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const model = {
      hunks: [{ header: '', index: 0, lines: lines.map((line, i) => ({ ...cleanLine({ t: 'ctx', new: i + 1, old: null, text: line }), ...(kinds ? { region: kinds[i] } : {}) })) }],
      gaps: [],
      digits: digits([], lines.length),
      cols: 0,
      oneSided: 'add',
      counts: { add: 0, del: 0 },
    };
    model.cols = widestColumns(model.hunks);
    shown.model = model;
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(model);
    annotator.prepare(tgt, model.hunks[0].lines);
    body = renderBody(scroll, model, { ...bodyOptions(tgt, model), layout: 'unified', hunkActions: null, context: null, words: false });
    reportLost(annotator.attach(body));
    if (anchor) restoreAnchor(anchor);
  }

  function renderUnmerged(tgt) {
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(null);
    updateChips(tgt, null, null);
    showState(tr('df_conflictGone'), [h('button', { type: 'button', class: 'btn', text: tr('git_resolve'), onclick: () => resolve(tgt) })]);
  }

  // ---- conflicts ----
  // The three-way view when the server can describe the conflict as blocks (GET /git/conflict);
  // the file with its markers until that is known, when it cannot, or when asked for.
  function renderConflict(tgt, data, anchor) {
    if (merge?.path !== tgt.path) merge = { path: tgt.path, info: null, sig: '', picks: [], markers: false };
    if (merge.info && !merge.markers) drawMerge(tgt, data);
    else drawMarkers(tgt, data, anchor);
    loadConflict(tgt);
  }

  async function loadConflict(tgt) {
    const token = ++mergeSeq;
    let info;
    try { info = await store.conflict(tgt.path); } catch (e) { return; } // the markers stay
    if (dead || token !== mergeSeq || merge?.path !== tgt.path || !shown?.data.conflict || shown.target.path !== tgt.path) return;
    const had = merge.info;
    if (!info.blocks) {
      merge.info = null;
      if (had) showConflict();
      return;
    }
    const sig = JSON.stringify([info.blocks, info.eof]);
    // Other blocks: the choices made were about conflicts that are no longer these.
    if (sig !== merge.sig) merge.picks = [];
    const changed = !had || sig !== merge.sig;
    merge.info = info;
    merge.sig = sig;
    if (changed) showConflict();
  }

  // Draws the conflicted file again, in the view that is now the one to show.
  function showConflict() {
    const { target: tgt, data } = shown;
    teardownBody();
    hideBanner();
    if (merge.info && !merge.markers) drawMerge(tgt, data);
    else drawMarkers(tgt, data, null);
  }

  function drawMerge(tgt, data) {
    delete shown.model;
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(null);
    updateChips(tgt, null, null);
    scroll.replaceChildren(createMergeView({
      tr, info: merge.info, picks: merge.picks,
      onSave: (text) => saveMerge(tgt, data, text),
      onMarkers: () => { merge.markers = true; showConflict(); scroll.focus({ preventScroll: true }); },
    }));
    scroll.scrollTop = 0;
    scroll.setAttribute('aria-label', tr('df_mergeTitle'));
  }

  async function saveMerge(tgt, data, text) {
    // The three sides come from the index: what was edited by hand in the file is not in them.
    if (!conflictRegions(data.text).count) {
      const ok = await store.ctx.ui.confirm({ title: tr('df_mergeHandTitle', { name: baseName(tgt.path) }), body: tr('df_mergeHandBody'), okLabel: tr('df_mergeSave'), danger: true });
      if (!ok) return;
    }
    const outcome = await store.actions.resolve(tgt.path, text);
    if (outcome.ok && merge?.path === tgt.path) merge = null;
  }

  function drawMarkers(tgt, data, anchor) {
    const { kinds } = conflictRegions(data.text);
    const threeWay = merge?.info
      ? h('button', { type: 'button', class: 'btn', text: tr('df_mergeThreeWay'), onclick: () => { merge.markers = false; showConflict(); scroll.focus({ preventScroll: true }); } })
      : null;
    showBanner(tr('df_conflictHint'), tr('git_resolve'), () => resolve(tgt), threeWay);
    renderText(tgt, data.text, kinds, anchor);
    if (anchor) return;
    const first = body.records.find((r) => r.line.region === 'marker-ours');
    if (first) {
      body.ensureView(first);
      first.els[0].scrollIntoView({ block: 'center' });
    }
  }

  function renderPlain(tgt, data, anchor) {
    renderText(tgt, data.text, null, anchor);
    showBanner(tr('df_plainHint'), tr('df_backToDiff'), () => { plainFile = false; reload(); });
    updateChips(tgt, null, null);
  }

  function showState(message, actions = [], { busy = false, error = false, detail = '' } = {}) {
    setStale(false);
    scroll.classList.add('df-scroll-state');
    scroll.replaceChildren(h('div', { class: 'df-state' + (error ? ' df-state-error' : ''), role: error ? 'alert' : 'status', 'aria-busy': busy ? 'true' : null },
      h('p', { text: message }),
      detail ? h('p', { class: 'df-state-sub muted df-sizes', text: detail }) : null,
      actions.length ? h('div', { class: 'df-state-actions' }, ...actions) : null));
    scroll.setAttribute('aria-label', message);
  }

  function editorButton(tgt) {
    if (typeof store.ctx.openFile !== 'function') return null;
    return h('button', { type: 'button', class: 'btn', text: tr('df_openEditor'), onclick: () => openInEditor(tgt) });
  }

  function renderNothing(tgt, data) {
    let message;
    const actions = [];
    if (data.directory) message = tr(store.state.status?.truncated ? 'df_folder' : 'df_nestedRepo');
    else if (data.status === 'unchanged') message = tr('df_noChanges');
    else if (data.oldMode && data.newMode && data.oldMode !== data.newMode) message = tr('df_mode', { old: data.oldMode, new: data.newMode });
    else if (tgt.kind === 'renamed') message = tr('df_renamed');
    else if (['added', 'untracked', 'deleted'].includes(tgt.kind)) message = tr('df_emptyFile');
    else if (store.prefs.get('hideWs')) {
      message = tr('df_onlyWs');
      actions.push(h('button', { type: 'button', class: 'btn', text: tr('df_showWs'), onclick: () => store.prefs.set('hideWs', false) }));
    } else message = tr('df_metaOnly');
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(null);
    updateChips(tgt, data, null);
    showState(message, actions);
    if (data.oldPath && data.oldPath !== tgt.path) scroll.firstChild.append(h('p', { class: 'muted df-state-sub', text: tr('df_renamedFrom', { path: data.oldPath }) }));
  }

  function loadAnyway() {
    forced = true;
    showState(tr('df_loading'), [], { busy: true });
    scroll.focus({ preventScroll: true });
    reload();
  }

  // `data.limit` comes back when even a forced load is over the ceiling.
  function renderTooLarge(tgt, data) {
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(null);
    updateChips(tgt, null, null);
    const { limit } = data;
    // Redrawn (a resize, a language) while the forced load is on its way: keep saying so.
    if (forced && !limit) { showState(tr('df_loading'), [], { busy: true }); return; }
    const actions = [];
    if (!limit) actions.push(h('button', { type: 'button', class: 'btn df-load', text: tr('df_loadAnyway'), onclick: () => loadAnyway() }));
    if (tgt.kind !== 'deleted') {
      actions.push(h('button', { type: 'button', class: 'btn', text: tr('df_showFile'), onclick: () => { plainFile = true; reload(); } }));
    }
    actions.push(editorButton(tgt));
    const message = limit
      ? tr('df_tooLargeLimit', { size: formatBytes(limit.bytes), lines: limit.lines.toLocaleString(document.documentElement.lang || undefined) })
      : tr('df_tooLarge');
    showState(message, actions.filter(Boolean));
  }

  // "12 KB → 15 KB", or which side does not exist.
  function sizeSummary({ oldSize, newSize }) {
    const before = typeof oldSize === 'number';
    const after = typeof newSize === 'number';
    if (before && after) return formatBytes(oldSize) + ' → ' + formatBytes(newSize);
    if (after) return tr('df_sizeNew', { size: formatBytes(newSize) });
    return before ? tr('df_sizeDeleted', { size: formatBytes(oldSize) }) : '';
  }

  // Where each side of a binary file comes from, for image previews.
  function refs(tgt) {
    if (tgt.scope === 'staged') return { before: 'HEAD', after: 'index' };
    if (tgt.scope === 'base') return { before: store.state.compare?.mergeBase || store.state.status?.mergeBase || store.baseRef(), after: undefined };
    if (tgt.scope.startsWith('commit:')) return { before: tgt.scope.slice(7) + '^', after: tgt.scope.slice(7) };
    return { before: 'index', after: undefined };
  }

  function renderBinary(tgt, data) {
    addEl.textContent = '';
    delEl.textContent = '';
    updateLayoutButtons(null);
    updateChips(tgt, data, null);
    const image = IMAGE.test(tgt.path);
    showState(tr(image ? 'df_isImage' : 'df_binary'), [editorButton(tgt)].filter(Boolean), { detail: sizeSummary(data) });
    if (image) renderImages(tgt, data);
  }

  // An SVG is text to git and a picture to everybody else: it can be looked at as either.
  const isDrawing = (tgt, data) => /\.svg$/i.test(tgt.path) && !unmerged(tgt, data) && !data.plain && !data.binary && !data.tooLarge && !!data.hunks?.length;

  function showPicture(on) {
    linesOf = null;
    if (store.prefs.get('svgPicture') === on) redraw(); else store.prefs.set('svgPicture', on);
  }

  function renderPicture(tgt, data) {
    const counts = countChanges(data.hunks);
    addEl.textContent = '+' + counts.add;
    delEl.textContent = '−' + counts.del;
    updateLayoutButtons(null);
    updateChips(tgt, data, null);
    showState(tr('df_isImage'), [h('button', { type: 'button', class: 'btn', text: tr('df_asText'), onclick: () => showPicture(false) }), editorButton(tgt)].filter(Boolean));
    renderImages(tgt, data);
  }

  // Before and after, always through <img>: there the script of an SVG does not run, and what it
  // links to is not loaded.
  function renderImages(tgt, data) {
    const { before, after } = refs(tgt);
    const oldPath = data.oldPath || tgt.path;
    const old = ['added', 'untracked'].includes(tgt.kind) ? null : imageSource(oldPath, before, before === 'index' ? 'HEAD' : null);
    const now = tgt.kind === 'deleted' ? null : imageSource(tgt.path, after, null);
    const pair = h('div', { class: 'df-images' });
    if (old) pair.append(figure(tr('df_before'), oldPath, old));
    if (now) pair.append(figure(tr('df_after'), tgt.path, now));
    scroll.firstChild.append(pair);
    if (!old || !now) return;
    // Both versions exist: they can also be laid over each other, with a divider to drag.
    const slider = imageSlider(old, now, oldPath, tgt.path);
    const modes = [['side', 'df_imageSide'], ['slider', 'df_imageSlider']].map(([mode, key]) => h('button', {
      type: 'button', class: 'ch-seg-btn', 'data-mode': mode, text: tr(key), onclick: () => { store.prefs.set('imageMode', mode); apply(); },
    }));
    const apply = () => {
      const mode = store.prefs.get('imageMode') === 'slider' ? 'slider' : 'side';
      for (const button of modes) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
      pair.hidden = mode !== 'side';
      slider.hidden = mode !== 'slider';
    };
    pair.before(h('span', { class: 'ch-seg df-image-mode', role: 'group', 'aria-label': tr('df_imageMode') }, modes));
    pair.after(slider);
    apply();
  }

  // One side of an image comparison, read once: a promise of { url, size }.
  function imageSource(path, ref, fallback) {
    // Not `seq`: a refresh that finds the same diff reads again without drawing again, and the
    // images on screen must still arrive.
    const token = drawing;
    const read = async (from) => {
      const res = await store.file(path, from);
      const bytes = await res.arrayBuffer();
      if (token !== drawing || dead) throw new Error('stale');
      const url = URL.createObjectURL(new Blob([bytes], { type: MIME[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] || 'application/octet-stream' }));
      urls.push(url);
      // An SVG without a size of its own gets one from the browser, which says nothing.
      const sized = !/\.svg$/i.test(path) || /<svg\b[^>]*\swidth\s*=\s*["'][\d.]+(px)?["']/i.test(new TextDecoder().decode(bytes));
      return { url, sized, size: bytes.byteLength };
    };
    const source = read(ref).catch((e) => (fallback ? read(fallback) : Promise.reject(e)));
    source.catch(() => {}); // each consumer says so itself
    return source;
  }

  function figure(label, path, source) {
    const img = h('img', { alt: label + ': ' + path });
    const caption = h('figcaption', { text: label });
    const box = h('figure', { class: 'df-image' }, h('div', { class: 'df-image-frame' }, img), caption);
    source.then(({ url, sized, size }) => {
      img.addEventListener('load', () => { caption.textContent = [label, sized && `${img.naturalWidth} × ${img.naturalHeight}`, formatBytes(size)].filter(Boolean).join(' · '); }, { once: true });
      img.addEventListener('error', () => {
        img.remove();
        caption.textContent = [label, tr('df_imageBroken'), formatBytes(size)].join(' · ');
      }, { once: true });
      img.src = url;
    }, (e) => {
      img.remove();
      caption.textContent = label + ' · ' + tr(whyMissing(e));
    });
    return box;
  }

  const whyMissing = (e) => (e?.status === 413 ? 'df_imageLarge' : 'df_imageMissing');

  // Before over after in one frame: the divider shows the old image on its left and the new one
  // on its right. The range input covers the frame, so a click, a drag and the arrow keys move it.
  function imageSlider(old, now, oldPath, path) {
    const beforeImg = h('img', { class: 'df-slide-before', alt: tr('df_before') + ': ' + oldPath });
    const afterImg = h('img', { class: 'df-slide-after', alt: tr('df_after') + ': ' + path });
    const range = h('input', { type: 'range', class: 'df-slide-range', min: '0', max: '100', step: '1', value: '50', 'aria-label': tr('df_imageDivider') });
    const stage = h('div', { class: 'df-slide-stage' }, afterImg, beforeImg, range, h('span', { class: 'df-slide-divider', 'aria-hidden': 'true' }));
    const place = () => stage.style.setProperty('--at', range.value + '%');
    range.addEventListener('input', place);
    place();
    const gone = (key) => { stage.replaceChildren(); box.lastChild.replaceChildren(h('span', { text: tr(key) })); };
    const box = h('div', { class: 'df-slide', hidden: true },
      h('div', { class: 'df-image-frame' }, stage),
      h('div', { class: 'df-slide-labels' }, h('span', { text: tr('df_before') }), h('span', { text: tr('df_after') })));
    Promise.all([old, now]).then(([a, b]) => {
      for (const img of [beforeImg, afterImg]) img.addEventListener('error', () => gone('df_imageBroken'), { once: true });
      beforeImg.src = a.url;
      afterImg.src = b.url;
    }, (e) => gone(whyMissing(e)));
    return box;
  }

  // ---- header state ----
  function updateHeader(tgt, data) {
    head.classList.toggle('df-head-empty', !tgt);
    badge.hidden = !tgt;
    copy.hidden = !tgt;
    stats.hidden = !tgt;
    if (!data) pictureBtn.hidden = true;
    stageBtn.hidden = !tgt || tgt.scope === 'base' || tgt.scope.startsWith('commit:');
    if (!tgt) {
      dirEl.textContent = '';
      nameEl.textContent = '';
      pathEl.title = '';
      chips.replaceChildren();
      navBox.hidden = true;
      return;
    }
    badge.className = 'ch-badge k-' + tgt.kind;
    badge.textContent = statusLetter(tgt.kind);
    setLabel(badge, tr('git_k_' + tgt.kind));
    const renamed = tgt.origPath && tgt.origPath !== tgt.path;
    if (renamed) {
      const [from, to] = renameLabel(tgt.origPath, tgt.path);
      dirEl.textContent = from === baseName(tgt.origPath) && dirName(tgt.path) ? dirName(tgt.path) + '/' : '';
      nameEl.textContent = from + ' → ' + to;
    } else {
      dirEl.textContent = dirName(tgt.path) ? dirName(tgt.path) + '/' : '';
      nameEl.textContent = baseName(tgt.path);
    }
    pathEl.title = renamed ? tgt.origPath + ' → ' + tgt.path : tgt.path;
    scroll.setAttribute('aria-label', tr('df_label', { path: tgt.path }));
    if (unmerged(tgt, data)) stageBtn.textContent = tr('git_resolve');
    else stageBtn.textContent = tr(tgt.scope === 'staged' ? 'df_unstageFile' : 'df_stageFile');
    const list = store.sequence(tgt);
    const at = list.findIndex((x) => store.sameTarget(x, tgt));
    navBox.hidden = !follow || at < 0 || list.length < 2;
    position.textContent = at >= 0 ? at + 1 + '/' + list.length : '';
    position.title = at >= 0 ? tr('df_position', { n: at + 1, total: list.length }) : '';
    prev.disabled = at <= 0;
    next.disabled = at < 0 || at >= list.length - 1;
    if (!data) {
      updateChips(tgt, null, null);
      addEl.textContent = '';
      delEl.textContent = '';
    }
  }

  function updateChips(tgt, data, model) {
    const scope = tgt.scope === 'staged' ? tr('df_scopeStaged')
      : tgt.scope === 'unstaged' ? tr('df_scopeUnstaged')
        : tgt.scope === 'untracked' ? tr('df_scopeUntracked')
          : tgt.scope === 'conflict' ? tr('df_scopeConflict')
            : tgt.scope === 'base' ? tr('df_scopeBase', { base: store.baseRef() })
              : tr('df_scopeCommit', { sha: tgt.scope.slice(7, 14) });
    const list = [h('span', { class: 'chip' + (tgt.scope === 'conflict' ? ' warn' : ''), text: scope })];
    if (model?.crlf) list.push(h('span', { class: 'chip', text: 'CRLF', title: tr('df_crlf') }));
    if (data?.oldMode && data?.newMode && data.oldMode !== data.newMode && data.hunks?.length) {
      list.push(h('span', { class: 'chip', text: data.oldMode.slice(-3) + ' → ' + data.newMode.slice(-3), title: tr('df_mode', { old: data.oldMode, new: data.newMode }) }));
    }
    if (model && store.prefs.get('hideWs')) list.push(h('span', { class: 'chip', text: tr('df_wsHidden'), title: tr('df_wsHiddenHint') }));
    if (wholeFile) list.push(h('span', { class: 'chip', text: tr('df_wholeFile') }));
    chips.replaceChildren(...list);
  }

  // `null` hides the controls: there are no lines to lay out.
  function updateLayoutButtons(model) {
    wrapBtn.hidden = !model;
    if (!model) { layoutBox.hidden = true; return; }
    const single = !!model.oneSided;
    const layout = single || unifiedOnly() ? 'unified' : store.prefs.get('layout');
    unifiedBtn.setAttribute('aria-pressed', String(layout === 'unified'));
    splitBtn.setAttribute('aria-pressed', String(layout === 'split'));
    splitBtn.disabled = single;
    splitBtn.title = single ? tr('df_oneSided') : tr('df_split') + ' (s)';
    layoutBox.hidden = unifiedOnly();
    wrapBtn.setAttribute('aria-pressed', String(wrapped()));
  }

  function showBanner(message, action, run, extra = null) {
    const button = h('button', { type: 'button', class: 'btn', text: action, onclick: run });
    banner.replaceChildren(h('span', { text: message.trim() }), extra ? h('span', { class: 'df-banner-actions' }, extra, button) : button);
    banner.hidden = false;
  }
  function hideBanner() {
    banner.hidden = true;
    banner.replaceChildren();
  }

  let drawnFoot = null;
  function updateFoot() {
    const unsent = store.notes.unsent().length;
    const notice = store.state.sendNotice;
    const hint = !!body && !store.prefs.get('hintSeen') && !store.notes.all().length;
    const sig = JSON.stringify([unsent, notice?.text, notice?.error, hint]);
    if (sig === drawnFoot) return;
    drawnFoot = sig;
    if (unsent) {
      foot.replaceChildren(
        notice?.error ? h('span', { class: 'df-foot-text ch-wrong', role: 'alert', text: notice.text })
          : h('span', { class: 'df-foot-text', text: tr(unsent === 1 ? 'rv_count1' : 'rv_count', { n: unsent }) }),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn rv-send', text: tr('rv_send'), onclick: () => store.notes.send() }));
      foot.hidden = false;
      return;
    }
    if (notice) {
      foot.replaceChildren(h('span', { class: 'df-foot-text', role: 'status', text: notice.text }));
      foot.hidden = false;
      return;
    }
    if (hint) {
      foot.replaceChildren(
        h('span', { class: 'muted df-foot-text', text: tr(coarse() ? 'rv_hintTouch' : 'rv_hint') }),
        h('span', { class: 'spacer' }),
        iconButton('x', tr('git_dismiss'), () => store.prefs.set('hintSeen', true)));
      foot.hidden = false;
      return;
    }
    foot.hidden = true;
    foot.replaceChildren();
  }

  function updateBusy() {
    const busy = !!store.state.busy;
    stageBtn.disabled = busy;
    for (const button of scroll.querySelectorAll('.df-hh-btn')) button.disabled = busy;
  }

  // ---- actions ----
  // Parts can be moved only from the real diff: not one with whitespace hidden, one loaded by
  // force (the server keeps its normal limits for parts), or a change that moves as a whole.
  const partial = (tgt) => !!tgt && !!shown?.data && !forced && !wholeOnly(shown.data) && !store.prefs.get('hideWs') && PARTS.includes(tgt.scope);
  const discardable = (tgt) => partial(tgt) && tgt.scope !== 'staged';
  // `source` is the hunk as the server sent it when the button was made: if the file has changed
  // since, the server refuses instead of acting on whatever now sits at the same place.
  // The pressed control is about to be disabled or removed: the keys stay with the diff.
  const keepKeys = () => scroll.focus({ preventScroll: true });
  const runHunk = (tgt, source, lines) => {
    keepKeys();
    dismissRefusal(); // what was refused before no longer matters
    return store.actions.hunk(tgt.scope === 'staged' ? 'unstage' : 'stage', tgt.path, source, { context: contextUsed(), lines });
  };

  function hunkActions(tgt, hunk) {
    if (!partial(tgt)) return [];
    const range = (/^@@[^@]*@@/.exec(hunk.header) || [''])[0];
    const source = shown.data.hunks[hunk.index];
    const button = (key, extra, run) => h('button', { type: 'button', class: 'df-hh-btn' + extra, text: tr(key), 'aria-label': tr(key) + ' ' + range, onclick: run });
    const out = [];
    if (discardable(tgt)) out.push(button('df_discardHunk', ' df-hh-discard', () => discardPart(tgt, source)));
    // For a new file the only hunk is the file itself: the header button stages it.
    if (tgt.scope !== 'untracked') out.push(button(tgt.scope === 'staged' ? 'df_unstageHunk' : 'df_stageHunk', '', () => runHunk(tgt, source)));
    return out;
  }

  // ---- discarding ----
  // It cannot be undone, so the question names the file and how much of it goes.
  function confirmDiscard(tgt, source, lines) {
    const changed = source.lines.filter((line) => line.t !== 'ctx').length;
    const n = lines ? lines.length : changed;
    const status = shown.data.status;
    // A new file without its lines is no file: the server removes it.
    const removes = (tgt.scope === 'untracked' || status === 'added') && n === changed;
    const key = removes ? 'df_discardNewFile' : status === 'deleted' ? 'df_discardRestore' : 'df_discardLines';
    return store.ctx.ui.confirm({
      title: tr(removes ? 'df_deleteTitle' : 'df_discardTitle'),
      body: tr(n === 1 ? key + '1' : key, { n, path: tgt.path }),
      okLabel: tr(removes ? 'git_deleteFile' : 'df_discard'),
      danger: true,
    });
  }

  async function discardPart(tgt, source, lines) {
    if (await confirmDiscard(tgt, source, lines)) await runDiscard(tgt, source, lines);
  }

  async function runDiscard(tgt, source, lines) {
    keepKeys();
    dismissRefusal();
    const outcome = await store.actions.discardHunk(tgt.path, source, { context: contextUsed(), lines });
    if (dead || outcome.ok) return;
    // Nothing was discarded: say why, and what can be done instead.
    const { failure } = outcome;
    if (failure.status === 400) refuse(tgt, tr('df_discardWhole'), tr('df_discardFile'), () => discardFile(tgt));
    else refuse(tgt, failure.flags.stale ? tr('df_discardStale') : failure.flags.conflicts ? tr('df_discardConflict') : failure.message);
  }

  function refuse(tgt, text, action = tr('git_dismiss'), run = dismissRefusal) {
    // The refresh after a refusal can move the viewer on: then say it over the next file.
    if (target()?.path !== tgt.path) { store.ctx.ui.toast(baseName(tgt.path) + ': ' + text, 'error'); return; }
    refusal = { path: tgt.path, text, action, run };
    showBanner(text, action, run);
  }

  function dismissRefusal() {
    if (!refusal) return;
    refusal = null;
    hideBanner();
    // A conflicted file has a banner of its own underneath.
    if (shown?.data?.conflict) redraw();
  }

  async function discardFile(tgt) {
    const name = baseName(tgt.path);
    const [title, body, okLabel] = tgt.scope === 'untracked'
      ? ['git_deleteOneTitle', 'git_deleteOneBody', 'git_deleteFile']
      : ['git_discardOneTitle', 'git_discardOneBody', 'git_discard'];
    if (!(await store.ctx.ui.confirm({ title: tr(title, { name }), body: tr(body), okLabel: tr(okLabel), danger: true }))) return;
    dismissRefusal();
    const outcome = await store.actions.discard(pathsOf(tgt));
    const skipped = outcome.value?.skipped?.length;
    if (skipped) store.ctx.ui.toast(tr(skipped === 1 ? 'git_skipped1' : 'git_skipped', { n: skipped }), 'info');
  }

  // Offered while lines are selected: the changed lines among them, when they sit in one hunk.
  function lineActions(records) {
    const tgt = target();
    if (!partial(tgt) || !shown?.data?.hunks?.length || !shown.model) return [];
    const picked = new Set(records.flatMap((r) => (r.line ? [r.line] : [r.left, r.right])).filter((l) => l && l.t !== 'ctx'));
    let hunk = null;
    const lines = [];
    for (const line of picked) {
      const owner = shown.model.hunks.find((x) => x.lines.includes(line));
      if (!owner || (hunk && owner !== hunk)) return [];
      hunk = owner;
      lines.push(owner.lines.indexOf(line));
    }
    if (!hunk) return [];
    lines.sort((a, b) => a - b);
    const source = shown.data.hunks[hunk.index];
    const count = (stem) => tr(lines.length === 1 ? stem + '1' : stem, { n: lines.length });
    const out = [];
    if (discardable(tgt)) {
      out.push({ label: count('df_discardSel'), danger: true, confirm: () => confirmDiscard(tgt, source, lines), run: () => runDiscard(tgt, source, lines) });
    }
    out.push({ label: count(tgt.scope === 'staged' ? 'df_unstageLines' : 'df_stageLines'), run: () => runHunk(tgt, source, lines) });
    return out;
  }

  const pathsOf = (tgt) => [tgt.path, ...(tgt.origPath && tgt.origPath !== tgt.path ? [tgt.origPath] : [])];

  async function stageFile() {
    const tgt = target();
    if (!tgt) return;
    // Staging a conflicted file marks it resolved: always through the check for markers.
    if (unmerged(tgt, dataOf(tgt))) resolve(tgt);
    else if (tgt.scope === 'staged') store.actions.unstage(pathsOf(tgt));
    else store.actions.stage(pathsOf(tgt));
  }

  async function resolve(tgt) {
    let marked = false;
    try {
      const text = await (await store.file(tgt.path)).text();
      marked = conflictRegions(text).count > 0;
    } catch (e) { /* the server decides */ }
    if (marked) {
      const ok = await store.ctx.ui.confirm({ title: tr('git_resolveTitle', { name: baseName(tgt.path) }), body: tr('git_resolveBody'), okLabel: tr('git_stage'), danger: true });
      if (!ok) return;
    }
    store.actions.stage([tgt.path]);
  }

  async function copyPath() {
    const tgt = target();
    if (!tgt) return;
    const ok = await copyText(tgt.path);
    store.ctx.ui.toast(ok ? tr('git_copied') : tr('git_copyFailed'), ok ? 'info' : 'error');
  }

  const absolute = (path) => (store.workspace.path || '').replace(/\/$/, '') + '/' + path;

  function openInEditor(tgt) {
    const line = annotator.lastLine();
    store.ctx.openFile(absolute(tgt.path), { line: line?.new ?? undefined });
  }

  async function insertPath(tgt) {
    const quoted = /[^\w./@+-]/.test(tgt.path) ? "'" + tgt.path.replace(/'/g, "'\\''") + "'" : tgt.path;
    try {
      await store.ctx.sendToAgent(quoted + ' ', { enter: false });
    } catch (e) {
      store.ctx.ui.toast(tr('git_insertFailed', { error: errorText(e) }), 'error');
    }
  }

  function nav(step) {
    const tgt = target();
    if (!tgt || !follow) return;
    const list = store.sequence(tgt);
    const at = list.findIndex((x) => store.sameTarget(x, tgt));
    const to = list[at + step];
    if (to) store.setCurrent(to, { from: 'view' });
  }

  // ---- hunks ----
  function nextHunk(step) {
    if (!body) return;
    if (shown.data.conflict) {
      const starts = body.records.filter((r) => r.line.region === 'marker-ours');
      const current = firstVisibleRecord(scroll, body.records);
      const i = body.records.indexOf(current);
      const to = step > 0 ? starts.find((r) => body.records.indexOf(r) > i + 1) : [...starts].reverse().find((r) => body.records.indexOf(r) < i);
      if (to) {
        body.ensureView(to);
        annotator.setCursor(to, 'new', { scroll: false });
        to.els[0].scrollIntoView({ block: 'start' });
      }
      return;
    }
    const top = scroll.getBoundingClientRect().top;
    const heads = [...body.content.querySelectorAll(body.columnsMode ? '.df-side-old .df-hh' : '.df-hh')];
    let index = step > 0
      ? heads.findIndex((el) => el.getBoundingClientRect().top > top + 4)
      : heads.length - 1 - [...heads].reverse().findIndex((el) => el.getBoundingClientRect().top < top - 4);
    if (step < 0 && index >= heads.length) index = -1;
    if (index < 0 || index >= heads.length) return;
    const hunkIndex = Number(heads[index].dataset.hunk);
    const segment = body.ensureHunk(hunkIndex);
    if (!segment) return;
    const changed = segment.records.find((r) => (r.line ? r.line.t !== 'ctx' : (r.left && r.left.t !== 'ctx') || (r.right && r.right.t !== 'ctx')));
    if (changed) annotator.setCursor(changed, changed.line ? 'new' : changed.right ? 'new' : 'old', { scroll: false });
    segment.boxes[0].head.scrollIntoView({ block: 'start' });
  }

  // ---- menus and help ----
  function openOptions() {
    const tgt = target();
    const p = store.prefs;
    const layout = p.get('layout');
    const items = [
      !unifiedOnly() && { label: tr(layout === 'split' ? 'df_useUnified' : 'df_useSplit'), icon: 'sessions', action: () => p.set('layout', layout === 'split' ? 'unified' : 'split') },
      { label: tr(wrapped() ? 'df_noWrap' : 'df_wrap'), icon: 'rename', action: () => toggleWrap() },
      { label: tr(p.get('hideWs') ? 'df_showWs' : 'df_hideWs'), icon: 'eye', action: () => p.set('hideWs', !p.get('hideWs')) },
      !(shown?.model?.lines > COLOUR_LINES) && { label: tr(p.get('syntax') ? 'df_syntaxOff' : 'df_syntaxOn'), icon: 'edit', action: () => p.set('syntax', !p.get('syntax')) },
      { label: tr(p.get('palette') === 'blue' ? 'df_greenRed' : 'df_blueOrange'), icon: 'settings', action: () => p.set('palette', p.get('palette') === 'blue' ? 'default' : 'blue') },
      tgt && tgt.scope !== 'conflict' && !['added', 'deleted', 'untracked'].includes(tgt.kind) && {
        label: tr(wholeFile ? 'df_onlyChanges' : 'df_viewFile'), icon: 'file', action: () => { wholeFile = !wholeFile; reload(); },
      },
      '-',
      tgt && { label: tr('git_copyPath'), icon: 'copy', action: () => copyPath() },
      tgt && { label: tr('git_insertPath'), icon: 'terminal', action: () => insertPath(tgt) },
      tgt && typeof store.ctx.openFile === 'function' && tgt.kind !== 'deleted' && { label: tr('df_openEditor'), icon: 'edit', action: () => openInEditor(tgt) },
      tgt && onPopOut && { label: tr('df_popOut'), icon: 'plus', action: () => onPopOut(tgt) },
      tgt && (tgt.scope === 'unstaged' || tgt.scope === 'untracked') && !unmerged(tgt, dataOf(tgt)) && !dataOf(tgt)?.submodule && !dataOf(tgt)?.directory && {
        label: tr(tgt.scope === 'untracked' ? 'git_deleteFile' : 'git_discard'), icon: 'trash', danger: true, action: () => discardFile(tgt),
      },
      '-',
      { label: tr('df_shortcuts'), icon: 'eye', action: () => help() },
    ].filter(Boolean);
    const box = more.getBoundingClientRect();
    store.ctx.ui.menu(items, box.right - 240, box.bottom + 2);
  }

  function help() {
    const rows = [
      [['n', 'p'], 'df_kHunks'], [['j', 'k', ']', '['], 'df_kFiles'], [['↑', '↓'], 'df_kCursor'], [['Shift', '↑', '↓'], 'df_kSelect'],
      [['c'], 'df_kNote'], [['u', 's'], 'df_kLayout'], [['w'], 'df_wrap'], [['h'], 'df_hideWs'], [['?'], 'df_kHelp'],
    ];
    openModal(tr('df_shortcuts'), (close) => h('div', { class: 'ask ch-help' },
      h('h2', { text: tr('df_shortcuts') }),
      h('dl', { class: 'shortcuts' }, ...rows.flatMap(([keys, label]) => [h('dt', {}, ...keys.map((key) => h('kbd', { text: key }))), h('dd', { text: tr(label) })])),
      h('div', { class: 'ask-actions' }, h('button', { type: 'button', class: 'btn', text: tr('git_close'), onclick: () => close() }))), { small: true });
  }

  // ---- keyboard ----
  function onKey(e) {
    if (e.defaultPrevented || e.metaKey) return;
    // AltGr produces [ and ] on many layouts and arrives as Ctrl+Alt.
    if ((e.ctrlKey || e.altKey) && !e.getModifierState?.('AltGraph')) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    const onButton = !!e.target.closest?.('button, a');
    const p = store.prefs;
    const keys = {
      n: () => nextHunk(1),
      p: () => nextHunk(-1),
      j: () => nav(1),
      ']': () => nav(1),
      k: () => nav(-1),
      '[': () => nav(-1),
      u: () => p.set('layout', 'unified'),
      s: () => !unifiedOnly() && p.set('layout', 'split'),
      w: () => toggleWrap(),
      h: () => p.set('hideWs', !p.get('hideWs')),
      '?': () => help(),
      c: () => !stale && annotator.comment(),
    };
    let run = keys[e.key];
    const inScroll = scroll.contains(e.target) && !stale;
    if (!run && inScroll) {
      if (e.key === 'ArrowDown') run = () => annotator.move(1, e.shiftKey);
      else if (e.key === 'ArrowUp') run = () => annotator.move(-1, e.shiftKey);
      else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && body?.layout === 'split') {
        if (!annotator.switchSide(e.key === 'ArrowLeft' ? 'old' : 'new')) return;
        run = () => {};
      } else if (e.key === 'Enter' && !onButton) run = () => annotator.comment();
    }
    if (e.key === 'Escape') {
      if (annotator.escape()) run = () => {};
      else if (onBack) run = () => onBack();
      else return;
    }
    if (!run) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  }
  root.addEventListener('keydown', onKey);

  // Selecting text in one column must not take the other one with it.
  scroll.addEventListener('pointerdown', (e) => {
    const side = e.target.closest?.('[data-col]')?.dataset.col;
    if (side) scroll.dataset.selside = side;
  });

  // ---- subscriptions ----
  const visible = () => isShown(root);
  const off = store.subscribe((kind, detail) => {
    if (dead) return;
    if (kind === 'current' && follow) load('select');
    else if (kind === 'status' || kind === 'tick') {
      const tgt = target();
      if (kind === 'status' && tgt) updateHeader(tgt, dataOf(tgt));
      if (visible()) refreshDiff();
    } else if (kind === 'compare' && target()?.scope === 'base') {
      if (visible()) refreshDiff();
    } else if (kind === 'reload') {
      if (visible() && shown) load('refresh', { fresh: true });
    } else if (kind === 'prefs') {
      if (RENDER_PREFS.has(detail)) redraw();
      // Whitespace is hidden by the server, so that one needs the diff again.
      else if (detail === 'hideWs' && shown) load('select');
      else if (detail === 'palette') root.classList.toggle('ch-palette-blue', store.prefs.get('palette') === 'blue');
      else if (detail === 'hintSeen') updateFoot();
    } else if (kind === 'notes') {
      if (detail !== 'place') annotator.refreshNotes();
      updateFoot();
    } else if (kind === 'busy') updateBusy();
    else if (kind === 'stale') load('refresh');
    else if (kind === 'reveal' && shown && store.sameTarget(shown.target, target())) revealPending();
  }, visible);

  // Labels are written when the elements are made: write them again when the language changes.
  let drawnLang = document.documentElement.lang;
  const relang = new MutationObserver(() => {
    if (document.documentElement.lang === drawnLang) return;
    drawnLang = document.documentElement.lang;
    if (back) back.querySelector('span').textContent = tr('df_back');
    setLabel(copy, tr('git_copyPath'));
    setLabel(prev, tr('df_prevFile') + ' (k)');
    setLabel(next, tr('df_nextFile') + ' (j)');
    unifiedBtn.textContent = tr('df_unified');
    unifiedBtn.title = tr('df_unified') + ' (u)';
    splitBtn.textContent = tr('df_split');
    layoutBox.setAttribute('aria-label', tr('df_viewMode'));
    wrapBtn.textContent = tr('df_wrapShort');
    wrapBtn.title = tr('df_wrap') + ' (w)';
    pictureBtn.textContent = tr('df_picture');
    pictureBtn.title = tr('df_pictureHint');
    setLabel(more, tr('df_options'));
    forcedNote.textContent = tr('df_forcedNote');
    refusal = null; // worded in the old language
    drawnFoot = null;
    if (shown) redraw();
    else load('select');
  });
  relang.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  // The container can be any size (a floating window, a narrow panel), whatever the screen is.
  function fit(width, height) {
    if (!width || !height) return; // hidden: keep what is there
    const was = [unifiedOnly(), wrapped()];
    narrow = width < (narrow ? NARROW + 40 : NARROW); // some slack, so a drag does not flicker
    tiny = width < TINY;
    root.classList.toggle('df-short', height < 420);
    if (was[0] !== unifiedOnly() || was[1] !== wrapped()) redraw();
    else body?.updateBars();
  }
  let sizing = 0;
  const sizer = new ResizeObserver(() => {
    cancelAnimationFrame(sizing);
    sizing = requestAnimationFrame(() => { if (!dead) fit(root.clientWidth, root.clientHeight); });
  });
  sizer.observe(root);
  fit(root.clientWidth, root.clientHeight);

  // A tab that comes back into view shows the current state at once.
  const seen = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && shown) load('refresh');
  });
  seen.observe(root);

  const unhold = follow ? store.hold(() => (annotator.hasText() && shown ? shown.target : null)) : null;
  load('select');

  return {
    el: root,
    focus: () => scroll.focus({ preventScroll: true }),
    setTarget(tgt) {
      fixed = tgt;
      load('select');
    },
    destroy() {
      dead = true;
      seq += 1;
      clearTimeout(later);
      clearTimeout(settleTimer);
      document.removeEventListener('selectionchange', onSelection);
      unhold?.();
      off();
      seen.disconnect();
      relang.disconnect();
      sizer.disconnect();
      cancelAnimationFrame(sizing);
      teardownBody();
      annotator.destroy();
      root.remove();
    },
  };
}
