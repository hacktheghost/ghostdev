// A workspace's checkpoints: snapshots of its files taken before each prompt. What changed since
// one of them (drawn by the app's diff renderer), and putting files back, which saves the
// present state first so it can be undone. What a snapshot left out is listed with it; whether
// files that look like secrets are saved too is chosen here, for the whole project.
import { h, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { addStrings, has, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import { renderBody } from '../diff/body.js';
import { cleanLine, contextFromFullDiff, countChanges, digits, findGaps, markPairs, oneSided, widestColumns } from '../diff/model.js';
import { langOf } from '../diff/highlight.js';
import diffStrings from '../panels/changes.i18n.js';
import { restorePaths, restorePlan } from './model.js';
import {
  agentBusy, button, count, debounce, errorText, failToast, getJson, stateBlock, streaming, timeEl, unsupported, when, whileShown, wsName,
} from './ui.js';

addStrings(diffStrings);

const LIST_CAP = 500;       // files drawn in the list
const COLOUR_LINES = 6000;
const WHOLE_FILE = 100000;
const SPLIT_FROM = 720;     // px of diff width below which two sides cannot be read
const STATUS = { A: 'added', D: 'deleted', M: 'modified', R: 'renamed' };

function buildModel(data) {
  const hunks = data.hunks.map((hunk, index) => ({ ...hunk, index, lines: hunk.lines.map(cleanLine) }));
  for (const hunk of hunks) markPairs(hunk.lines);
  return {
    hunks,
    gaps: findGaps(hunks, { whole: data.status === 'added' || data.status === 'deleted' }),
    digits: digits(hunks),
    cols: widestColumns(hunks),
    oneSided: oneSided(hunks),
    counts: countChanges(hunks),
    lines: hunks.reduce((n, hunk) => n + hunk.lines.length, 0),
  };
}

const statText = (stat) => (stat && stat.files
  ? t(stat.files === 1 ? 'in_oneFile' : 'in_nFiles', { n: count(stat.files) })
  : t('in_noFileChange'));

export function checkpointsView(root, wsId) {
  let items = [];
  let selected = null;       // checkpoint id
  let files = null;          // what changed from it to now
  let totals = null;
  let file = null;           // path shown
  let skipped = [];          // files the last restore left alone
  const chosen = new Set();
  let dead = false;
  let listSeq = 0;
  let filesSeq = 0;
  let fileSeq = 0;
  let body = null;           // the diff renderer's handle
  let shownDiff = '';
  let narrowDetail = false;  // on narrow widths: the detail instead of the list

  const title = h('h2', { class: 'in-h' });
  const save = button(t('in_saveCheckpoint'), () => create(), { icon: 'plus', needs: 'editor' });
  const head = h('header', { class: 'in-head' }, h('div', { class: 'in-title' }, title), h('div', { class: 'in-actions' }, save));
  const list = h('ul', { class: 'in-cplist', 'aria-label': t('in_checkpoints') });
  const listNote = h('p', { class: 'muted pad in-cpnote', hidden: true });
  const secretsBox = h('input', { type: 'checkbox', onchange: () => saveSecrets(secretsBox.checked) });
  const secrets = h('label', { class: 'check-row in-secrets', hidden: true }, secretsBox,
    h('span', {}, t('in_secretsToggle'), h('small', { class: 'muted', text: t('in_secretsHint') })));
  const listCol = h('div', { class: 'in-cpcol' }, secrets, listNote, list);

  const back = button(t('in_back'), () => { narrowDetail = false; layout(); }, { icon: 'left', kind: 'in-small in-back' });
  const detailTitle = h('h3', { class: 'in-h3' });
  const detailTotals = h('span', { class: 'muted in-cptotals' });
  const restoreChosen = button('', () => restore([...chosen]), { kind: 'in-small', needs: 'editor' });
  const restoreAll = button(t('in_restoreAll'), () => restore(null), { kind: 'in-small', icon: 'restore', needs: 'editor' });
  const detailBar = h('div', { class: 'in-cpbar' }, back, h('div', { class: 'in-cpheading' }, detailTitle, detailTotals), h('span', { class: 'spacer' }), restoreChosen, restoreAll);
  const skippedNote = h('div', { class: 'in-skipped', role: 'status', hidden: true });
  const leftOutSummary = h('summary', {});
  const leftOutList = h('ul', {});
  const leftOutMore = h('p', { class: 'muted', hidden: true });
  const leftOut = h('details', { class: 'in-leftout', hidden: true }, leftOutSummary, leftOutList, leftOutMore);
  const fileList = h('ul', { class: 'in-cpfiles', 'aria-label': t('in_changedFiles') });
  const fileMore = h('p', { class: 'muted pad', hidden: true });
  const filesBox = h('div', { class: 'in-cpfilesbox' }, fileList, fileMore);
  const diffName = h('p', { class: 'in-cpname', hidden: true });
  const scroll = h('div', { class: 'df-scroll', tabindex: '0', role: 'region', 'aria-label': t('in_diff') });
  const diffBox = h('div', { class: 'in-cpdiff' }, diffName, h('div', { class: 'df' }, scroll));
  const detailState = h('div', { class: 'in-fill', hidden: true });
  const detail = h('div', { class: 'in-cpdetail' }, detailBar, skippedNote, leftOut, detailState, filesBox, diffBox);

  const split = h('div', { class: 'in-cps' }, listCol, detail);
  const state = h('div', { class: 'in-fill', hidden: true });
  root.classList.add('in-checkpoints');
  root.append(head, state, split);
  split.hidden = true;

  function layout() {
    split.classList.toggle('is-detail', narrowDetail);
  }

  // ---- the list ----

  function createItem(item) {
    const time = timeEl(item.at);
    const trigger = h('span', { class: 'in-cptrigger' });
    const text = h('span', { class: 'in-cptext' });
    const stat = h('span', { class: 'muted in-cpstat' });
    const el = h('button', { type: 'button', class: 'in-cp', onclick: () => select(node.item.id, { focus: true }) },
      h('span', { class: 'in-cpline' }, time, trigger), text, stat);
    const node = { el: h('li', {}, el), button: el, trigger, text, stat, item };
    return node;
  }

  function triggerName(item) {
    if (item.trigger === 'restore') {
      const target = items.find((x) => x.id === item.target);
      return target ? t('in_cp_beforeRestoreOf', { time: when(target.at) }) : t('in_cp_restore');
    }
    return t('in_cp_' + item.trigger);
  }

  function updateItem(node, item) {
    node.item = item;
    setText(node.trigger, triggerName(item));
    const said = item.label || item.prompt || '';
    setText(node.text, said);
    node.text.hidden = !said;
    setAttr(node.text, 'title', said);
    const notSaved = item.skipped ? ' · ' + t(item.skipped === 1 ? 'in_oneNotSaved' : 'in_nNotSaved', { n: count(item.skipped) }) : '';
    setText(node.stat, statText(item.stat) + (item.stat && item.stat.files ? ` +${item.stat.insertions} −${item.stat.deletions}` : '') + notSaved);
    setAttr(node.stat, 'title', t('in_sincePrevious'));
    node.button.setAttribute('aria-pressed', String(item.id === selected));
  }

  function renderList() {
    reconcile(list, items, (x) => x.id, createItem, updateItem);
    listNote.hidden = items.length > 0;
    setText(listNote, items.length ? '' : t('in_noCheckpoints'));
  }

  // ---- the detail ----

  // What this snapshot did not save: it cannot bring those files back.
  function renderLeftOut(item) {
    const n = item?.skipped || 0;
    leftOut.hidden = !n;
    if (!n) return;
    const paths = item.skippedPaths || [];
    setText(leftOutSummary, t(n === 1 ? 'in_oneLeftOut' : 'in_nLeftOut', { n: count(n) }));
    reconcile(leftOutList, paths, (x) => x.path, () => {
      const path = h('code', {});
      const why = h('span', { class: 'muted' });
      return { el: h('li', {}, path, why), path, why };
    }, (node, x) => {
      setText(node.path, x.path);
      setText(node.why, has('in_why_' + x.reason) ? t('in_why_' + x.reason) : String(x.reason));
    });
    leftOutMore.hidden = n <= paths.length;
    setText(leftOutMore, n > paths.length ? t('in_andMore', { n: count(n - paths.length) }) : '');
  }

  function renderDetail() {
    const item = items.find((x) => x.id === selected);
    renderLeftOut(item);
    detailBar.hidden = !item;
    filesBox.hidden = !item || !files || !files.length;
    diffBox.hidden = !item || !files || !files.length;
    skippedNote.hidden = !skipped.length;
    if (skipped.length) {
      skippedNote.replaceChildren(h('p', { text: t('in_leftAlone', { n: count(skipped.length) }) }),
        h('ul', {}, skipped.slice(0, 20).map((s) => h('li', {}, h('code', { text: s.path }), h('span', { class: 'muted', text: t(s.reason === 'blocked' ? 'in_skip_blocked' : 'in_skip_notSaved') })))),
        iconButton('x', t('dismiss'), () => { skipped = []; renderDetail(); }));
    }
    if (!item) {
      detailState.hidden = !items.length;
      detailState.replaceChildren(stateBlock(t('in_pickCheckpoint')));
      return;
    }
    setText(detailTitle, t('in_changesSince', { time: when(item.at) }));
    detailState.hidden = !!(files && files.length);
    if (!files) detailState.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    else if (!files.length) detailState.replaceChildren(stateBlock(t('in_sameAsThen')));
    setText(detailTotals, totals && files?.length ? `${t(totals.files === 1 ? 'in_oneFile' : 'in_nFiles', { n: count(totals.files) })} +${totals.insertions} −${totals.deletions}` : '');
    for (const path of chosen) if (!files?.some((f) => f.path === path)) chosen.delete(path);
    restoreAll.disabled = !files?.length;
    restoreChosen.hidden = !chosen.size;
    setText(restoreChosen.lastChild, t('in_restoreSelected', { n: count(chosen.size) }));
    renderFiles();
    const more = (files?.length || 0) - LIST_CAP;
    fileMore.hidden = more <= 0;
    setText(fileMore, more > 0 ? t('in_moreFiles', { n: count(more) }) : '');
  }

  const renderFiles = () => reconcile(fileList, (files || []).slice(0, LIST_CAP), (f) => f.path, createFile, updateFile);

  function createFile(f) {
    const box = h('input', { type: 'checkbox' });
    box.addEventListener('change', () => { if (box.checked) chosen.add(node.f.path); else chosen.delete(node.f.path); renderDetail(); });
    const letter = h('span', { class: 'in-kindletter' });
    const name = h('span', { class: 'in-cppath' });
    const counts = h('span', { class: 'in-cpcounts' });
    const open = h('button', { type: 'button', class: 'in-cpfile', onclick: () => showFile(node.f.path) }, letter, name, counts);
    const node = { el: h('li', {}, box, open), box, open, letter, name, counts, f };
    return node;
  }

  function updateFile(node, f) {
    node.f = f;
    node.box.checked = chosen.has(f.path);
    setAttr(node.box, 'aria-label', t('in_chooseFile', { path: f.path }));
    const kind = STATUS[f.status] || 'modified';
    setText(node.letter, f.status);
    setClass(node.letter, 'in-kindletter is-' + kind);
    setAttr(node.letter, 'title', t('in_status_' + kind));
    const said = f.origPath ? `${f.origPath} → ${f.path}` : f.path;
    setText(node.name, said);
    setAttr(node.open, 'title', said);
    node.counts.replaceChildren(...(f.binary ? [h('span', { class: 'muted', text: t('df_binary') })]
      : [h('span', { class: 'add', text: '+' + f.insertions }), h('span', { class: 'del', text: '−' + f.deletions })]));
    node.open.setAttribute('aria-pressed', String(f.path === file));
  }

  // ---- one file's diff ----

  function dropBody() {
    body?.destroy();
    body = null;
  }
  function diffMessage(text, kind = 'empty') {
    dropBody();
    shownDiff = 'm:' + text;
    scroll.classList.add('df-scroll-state');
    scroll.replaceChildren(stateBlock(text, { kind }));
  }

  async function showFile(path, { quiet = false } = {}) {
    const seq = ++fileSeq;
    const id = selected;
    file = path;
    renderFiles();
    if (!path) { diffName.hidden = true; diffMessage(t('in_pickFile')); return; }
    diffName.hidden = false;
    setText(diffName, path);
    if (!quiet) diffMessage(t('loading'), 'loading');
    let data;
    try {
      data = await getJson('checkpoints/diff', { ws: wsId, id, path });
    } catch (e) {
      if (!dead && seq === fileSeq) diffMessage(errorText(e), 'error');
      return;
    }
    if (dead || seq !== fileSeq || id !== selected) return;
    const wide = diffBox.clientWidth >= SPLIT_FROM;
    const signature = JSON.stringify([id, path, wide, data]);
    if (signature === shownDiff) return;
    if (data.tooLarge) { diffMessage(t('df_tooLarge')); return; }
    if (data.binary) { diffMessage(t('df_binary')); return; }
    if (!data.hunks?.length) {
      diffMessage(t(data.status === 'added' || data.status === 'deleted' ? 'df_emptyFile' : data.status === 'renamed' ? 'df_renamed' : data.status === 'unchanged' ? 'in_fileSame' : 'df_metaOnly'));
      return;
    }
    const top = quiet ? scroll.scrollTop : 0;
    dropBody();
    shownDiff = signature;
    const model = buildModel(data);
    scroll.classList.remove('df-scroll-state');
    scroll.replaceChildren();
    body = renderBody(scroll, model, {
      layout: wide && !model.oneSided ? 'split' : 'unified',
      wrap: diffBox.clientWidth < 520,
      syntax: model.lines <= COLOUR_LINES,
      words: true,
      lang: langOf(data.path),
      t: (key) => t(key),
      label: t('df_label', { path: data.path }),
      hunkActions: null,
      decorate: null,
      context: () => getJson('checkpoints/diff', { ws: wsId, id, path, context: WHOLE_FILE }).then(contextFromFullDiff),
      onExpandError: () => toast(t('df_expandFailed'), 'error'),
    });
    scroll.scrollTop = top;
  }

  // ---- loading ----

  // `unchanged: 'skip'` is for the timer: an answer that says the same leaves the page alone,
  // and one that fails leaves what is shown.
  let filesSig = '';
  async function loadFiles({ quiet = false, unchanged = '' } = {}) {
    const seq = ++filesSeq;
    const id = selected;
    if (id === null) return;
    if (!quiet) { files = null; totals = null; renderDetail(); diffMessage(t('loading'), 'loading'); diffName.hidden = true; }
    let data;
    try {
      data = await getJson('checkpoints/diff', { ws: wsId, id });
    } catch (e) {
      if (dead || seq !== filesSeq || (unchanged === 'skip' && files)) return;
      filesSig = '';
      files = [];
      detailState.hidden = false;
      filesBox.hidden = diffBox.hidden = true;
      detailState.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), () => loadFiles())] }));
      return;
    }
    if (dead || seq !== filesSeq || id !== selected) return;
    const sig = JSON.stringify([id, data.files, data.totals]);
    if (unchanged === 'skip' && sig === filesSig) return;
    filesSig = sig;
    files = data.files;
    totals = data.totals;
    renderDetail();
    const keep = files.some((f) => f.path === file) ? file : files[0]?.path || null;
    showFile(keep, { quiet: quiet && keep === file });
  }

  function select(id, { focus = false } = {}) {
    narrowDetail = true;
    layout();
    if (id !== selected) {
      selected = id;
      file = null;
      chosen.clear();
      skipped = [];
      renderList();
      loadFiles();
    }
    if (focus && back.getClientRects().length) back.focus({ preventScroll: true });
  }

  // ---- what a snapshot takes ----

  const projectId = () => store.workspace(wsId)?.projectId || null;
  let asked = 0; // only the answer to the latest request counts
  async function loadSecrets() {
    const project = projectId();
    if (!project) return;
    const mine = ++asked;
    try {
      const said = await getJson('checkpoints/settings', { project });
      if (dead || mine !== asked) return;
      secretsBox.checked = !!said.includeSecrets;
      secrets.hidden = false;
    } catch (e) { /* a server without the setting: nothing to show */ }
  }
  async function saveSecrets(include) {
    const project = projectId();
    if (!project) return;
    if (include && !(await askDialog({ title: t('in_secretsConfirmTitle'), body: t('in_secretsConfirm'), okLabel: t('in_secretsConfirmOk') }))) {
      secretsBox.checked = false;
      return;
    }
    secretsBox.disabled = true;
    ++asked;
    try {
      const said = await post('checkpoints/settings', { project, includeSecrets: include });
      secretsBox.checked = !!said.includeSecrets;
    } catch (e) {
      secretsBox.checked = !include;
      failToast(e);
    }
    secretsBox.disabled = false;
  }

  let listing = false; // a list request is on its way
  async function load() {
    const seq = ++listSeq;
    listing = true;
    let next;
    try {
      next = await getJson('checkpoints', { ws: wsId });
    } catch (e) {
      if (dead || seq !== listSeq) return;
      listing = false;
      split.hidden = true;
      state.hidden = false;
      state.replaceChildren(unsupported(e) ? stateBlock(t('in_unsupported')) : stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), load)] }));
      return;
    }
    if (dead || seq !== listSeq) return;
    listing = false;
    items = next;
    state.hidden = true;
    split.hidden = false;
    setText(title, t('in_checkpointsOf', { name: wsName(wsId) }));
    if (selected !== null && !items.some((x) => x.id === selected)) selected = null;
    if (selected === null && items.length && root.clientWidth >= SPLIT_FROM) {
      selected = items[0].id;
      renderList();
      renderDetail();
      loadFiles();
      return;
    }
    renderList();
    renderDetail();
  }

  // ---- saving and restoring ----

  async function create() {
    const label = await askDialog({ title: t('in_saveCheckpoint'), body: t('in_labelOptional'), field: '', okLabel: t('in_save') });
    if (label === null) return;
    save.disabled = true;
    try {
      const result = await post('checkpoints/create', { ws: wsId, label });
      if (!result.created) toast(t('in_nothingNew'));
      await load();
      select(result.checkpoint.id);
    } catch (e) { failToast(e); }
    save.disabled = false;
  }

  // What the user is told before files change. -> the request's extra fields, or null.
  async function confirmRestore(item, paths) {
    let operation = null;
    try { operation = (await getJson('git/status', { ws: wsId })).operation || null; } catch (e) { /* the server checks again */ }
    const busy = agentBusy(wsId);
    const plan = restorePlan(files || [], paths ? new Set(paths) : null);
    const lines = [
      t(plan.back === 1 ? 'in_oneGoesBack' : 'in_nGoBack', { n: count(plan.back) }),
      plan.removed ? t(plan.removed === 1 ? 'in_oneIsDeleted' : 'in_nAreDeleted', { n: count(plan.removed) }) : '',
      t('in_undoable'),
      operation ? t('in_operationWarn', { operation }) : '',
      busy ? t('in_busyWarn') : t('in_busyLater'),
    ].filter(Boolean);
    const risky = busy || !!operation;
    const ok = await askDialog({
      title: t(paths ? 'in_restoreSomeTitle' : 'in_restoreTitle', { time: when(item.at) }),
      body: lines.join(' '),
      okLabel: t(risky ? 'in_restoreAnyway' : 'in_restore'),
      danger: true,
    });
    return ok ? { force: risky || undefined } : null;
  }

  async function restore(chosenPaths) {
    const item = items.find((x) => x.id === selected);
    if (!item || !files?.length) return;
    const paths = chosenPaths ? restorePaths(files, new Set(chosenPaths)) : undefined;
    const extra = await confirmRestore(item, chosenPaths);
    if (!extra) return;
    await send({ id: item.id, paths, ...extra });
  }

  // Sends a restore; when the server says the moment is bad, asks before insisting.
  async function send(request) {
    restoreAll.disabled = restoreChosen.disabled = true;
    try {
      const result = await post('checkpoints/restore', { ws: wsId, ...request });
      done(result, request);
    } catch (e) {
      if (e.status === 409 && (e.busy || e.inProgress)) {
        const again = await askDialog({
          title: t('in_restoreAnywayTitle'),
          body: e.busy ? t('in_busyWarn') : t('in_operationWarn', { operation: e.inProgress }),
          okLabel: t('in_restoreAnyway'),
          danger: true,
        });
        if (again) await send({ ...request, force: true });
      } else failToast(e);
    }
    restoreAll.disabled = !files?.length;
    restoreChosen.disabled = false;
  }

  function done(result, request) {
    skipped = result.skipped || [];
    chosen.clear();
    const { restored, deleted } = result.totals;
    if (!restored && !deleted) toast(t('in_restoreNothing'));
    else {
      // Undoing touches only what this restore touched, when the server listed all of it.
      const touched = [...result.restored, ...result.deleted];
      const complete = touched.length === restored + deleted && touched.length <= 2000;
      toast(t('in_restored', { restored: count(restored), deleted: count(deleted) }), 'info', {
        action: t('in_undo'),
        onAction: () => send({ id: result.undo, paths: complete ? touched : request.paths, force: undefined }),
      });
    }
    load().then(() => loadFiles({ quiet: true }));
    renderDetail();
  }

  const reload = debounce(() => loadFiles({ quiet: true }), 900);
  const offCheckpoint = subscribe('checkpoint', ({ ws, checkpoint }) => {
    if (ws !== wsId) return;
    items = [checkpoint, ...items.filter((x) => x.id !== checkpoint.id)];
    renderList();
    renderDetail();
    if (listing) load(); // the answer on its way may not have it
  });
  const offGit = subscribe('git', ({ ws }) => { if (ws === wsId && selected !== null) reload(); });
  const offWorkspaces = store.on('workspaces', () => {
    setText(title, t('in_checkpointsOf', { name: wsName(wsId) }));
    if (secrets.hidden) loadSecrets();
  });
  // The comparison is with the files on disk, which change without the server saying so.
  const stopWatch = whileShown(root, () => (streaming() ? 30000 : 6000), async () => {
    loadSecrets();
    await load();
    if (!dead && selected !== null && files) loadFiles({ quiet: true, unchanged: 'skip' });
  });

  layout();
  setText(title, t('in_checkpointsOf', { name: wsName(wsId) }));
  load();
  loadSecrets();
  return {
    destroy() {
      dead = true;
      offCheckpoint();
      offGit();
      offWorkspaces();
      stopWatch();
      reload.cancel();
      dropBody();
    },
  };
}
