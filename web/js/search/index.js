// Project search panel: text or a regular expression in the files of the selected workspace,
// results grouped by file, a jump to the line, and replacement with a preview of every change.
// The server does the matching (POST /git/search, /git/replace); see docs/search.md.
import { h, icon, iconButton } from '../core/dom.js';
import { addStrings } from '../i18n/index.js';
import { relative } from '../panels/files/fs.js';
import { diskChanged } from '../panels/files/viewer.js';
import {
  chosen, chosenIn, createSelection, dirOf, fileOff, keepUnchanged, matchOff, nameOf, replaceTargets, requestOf, sameQuery, segments,
  toggleFile, toggleMatch,
} from './model.js';
import strings from './strings.js';

addStrings(strings);

const TYPING_MS = 350;
const SHOWN_PER_FILE = 50; // rows drawn for a file until "more" is asked for

// What was typed survives a remount (language, panel switch), per workspace.
const memory = new Map();
const blank = () => ({ query: '', replace: '', include: '', regex: false, matchCase: false, word: false, replacing: false, including: false });

function mount(container, firstCtx) {
  let ctx = firstCtx;
  let dead = false;
  let seq = 0;
  let timer = null;
  let fields = null; // memory of the current workspace
  let asked = null; // the request the results on screen answer
  let result = null;
  let failure = null;
  let busy = false;
  let replacingNow = false;
  let selection = createSelection();
  const collapsed = new Set();
  const expanded = new Set(); // files showing all their listed matches

  const t = (key, vars) => ctx.t(key, vars);
  const count = (stem, n) => t(n === 1 ? stem + '1' : stem, { n: n.toLocaleString(ctx.lang) });

  const toggle = (label, text, key) => {
    const button = h('button', { type: 'button', class: 'sr-opt', 'aria-pressed': 'false', 'aria-label': label, title: label, text, onclick: () => {
      fields[key] = !fields[key];
      syncFields();
      run();
    } });
    button.dataset.key = key;
    return button;
  };
  const queryInput = h('input', { type: 'search', class: 'sr-query', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: t('sr_query'), 'aria-label': t('sr_query') });
  const options = [toggle(t('sr_case'), 'Aa', 'matchCase'), toggle(t('sr_word'), 'ab', 'word'), toggle(t('sr_regex'), '.*', 'regex')];
  const replaceToggle = iconButton('edit', t('sr_toggleReplace'), () => { fields.replacing = !fields.replacing; syncFields(); run(); if (fields.replacing) replaceInput.focus(); }, 'sr-mode');
  const includeToggle = iconButton('folder', t('sr_toggleInclude'), () => { fields.including = !fields.including; syncFields(); if (fields.including) includeInput.focus(); else if (fields.include) run(); }, 'sr-mode');
  const replaceInput = h('input', { type: 'text', class: 'sr-replace', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: t('sr_replaceWith'), 'aria-label': t('sr_replaceWith') });
  const replaceButton = h('button', { type: 'button', class: 'btn sr-go', text: t('sr_replaceAll'), disabled: true, onclick: () => replaceAll() });
  const includeInput = h('input', { type: 'text', class: 'sr-include', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: t('sr_include'), 'aria-label': t('sr_include') });
  const replaceRow = h('div', { class: 'sr-row', hidden: true }, replaceInput, replaceButton);
  const includeRow = h('div', { class: 'sr-row', hidden: true }, includeInput);
  const form = h('div', { class: 'sr-form' },
    h('div', { class: 'sr-row' }, queryInput, h('span', { class: 'sr-opts', role: 'group' }, options), replaceToggle, includeToggle),
    replaceRow, includeRow);
  const status = h('p', { class: 'sr-status', role: 'status' });
  const notes = h('div', { class: 'sr-notes' });
  const list = h('div', { class: 'sr-list', role: 'list', 'aria-label': t('sr_results') });
  const root = h('div', { class: 'sr' }, form, status, notes, list);
  container.append(root);

  // ---- fields ----
  function syncFields() {
    for (const button of options) button.setAttribute('aria-pressed', String(!!fields[button.dataset.key]));
    replaceToggle.setAttribute('aria-pressed', String(fields.replacing));
    includeToggle.setAttribute('aria-pressed', String(fields.including));
    replaceRow.hidden = !fields.replacing;
    includeRow.hidden = !fields.including;
  }

  function bind(next) {
    ctx = next;
    const id = ctx.workspace?.id || null;
    const usable = !!id && ctx.workspace.status !== 'creating';
    form.hidden = !usable;
    if (!usable) {
      seq += 1;
      fields = blank();
      asked = null;
      result = null;
      failure = null;
      busy = false;
      draw();
      return;
    }
    if (!memory.has(id)) memory.set(id, blank());
    const changed = fields !== memory.get(id);
    fields = memory.get(id);
    if (!changed) return;
    queryInput.value = fields.query;
    replaceInput.value = fields.replace;
    includeInput.value = fields.include;
    asked = null;
    result = null;
    failure = null;
    selection = createSelection();
    collapsed.clear();
    expanded.clear();
    syncFields();
    draw();
    run();
  }

  const currentRequest = () => requestOf({ ...fields, include: fields.including ? fields.include : '' });

  // ---- searching ----
  async function run({ force = false } = {}) {
    clearTimeout(timer);
    const body = currentRequest();
    if (!body) {
      seq += 1;
      asked = null;
      result = null;
      failure = null;
      busy = false;
      draw();
      return;
    }
    if (!force && !failure && sameQuery(body, asked)) return;
    const token = ++seq;
    busy = true;
    drawStatus();
    let data = null;
    let error = null;
    try {
      data = await ctx.api.post('git/search', { ws: ctx.workspace.id, ...body });
    } catch (e) {
      error = e;
    }
    if (dead || token !== seq) return;
    busy = false;
    asked = body;
    failure = error;
    // A new preview of the same search keeps what was left out; another search starts over.
    if (!result || !data || ['query', 'regex', 'matchCase', 'word', 'include'].some((key) => result.asked[key] !== body[key])) selection = createSelection();
    else keepUnchanged(selection, result.files, data.files);
    result = data ? { ...data, asked: body } : null;
    draw();
  }
  const later = () => { clearTimeout(timer); timer = setTimeout(() => run(), TYPING_MS); };

  // ---- drawing ----
  const previewing = () => !!result && 'replace' in result.asked;

  function failureText(e) {
    if (e.invalidPattern) return t('sr_badPattern', { detail: String(e.message).replace(/^invalid regular expression: /, '') });
    if (e.notGit) return t('sr_notRepo');
    if (e.code === 'files.readOnly') return t('sr_readOnly');
    return e.message || String(e);
  }

  function drawStatus() {
    status.classList.toggle('sr-error', !!failure && !busy);
    if (!ctx.workspace) status.textContent = t('sr_noWorkspace');
    else if (busy) status.textContent = t('sr_searching');
    else if (failure) status.textContent = failureText(failure);
    else if (!result) status.textContent = t('sr_hint');
    else if (!result.files.length) status.textContent = t('sr_none');
    else {
      const all = t('sr_summary', { matches: count('sr_matches', result.matches), files: count('sr_files', result.files.length) });
      const picked = chosen(selection, result.files);
      const partly = previewing() && picked.matches !== result.matches;
      status.textContent = partly ? t('sr_selected', { matches: count('sr_matches', picked.matches), files: count('sr_files', picked.files) }) : all;
    }
    const can = previewing() && !busy && !replacingNow && chosen(selection, result.files).matches > 0;
    replaceButton.disabled = !can;
    replaceButton.classList.toggle('primary', can);
  }

  function matchRow(file, match, index) {
    const parts = segments(match, previewing());
    const off = previewing() && matchOff(selection, file.path, index);
    const code = h('span', { class: 'sr-code' },
      parts.cutStart ? h('span', { class: 'sr-cut', text: '…' }) : null,
      parts.before,
      h('mark', { class: parts.to === null ? 'sr-hit' : 'sr-hit sr-old', text: parts.hit }),
      parts.to === null ? null : h('ins', { class: 'sr-new', text: parts.to }),
      parts.after);
    const open = h('button', {
      type: 'button', class: 'sr-match', title: t('sr_openAt', { path: file.path, line: match.line }),
      onclick: () => ctx.openFile((ctx.workspace.path || '').replace(/\/$/, '') + '/' + file.path, { line: match.line }),
    }, h('span', { class: 'sr-line', text: String(match.line) }), code);
    const skip = previewing() && !fileOff(selection, file.path)
      ? iconButton(off ? 'restore' : 'x', t(off ? 'sr_keepMatch' : 'sr_skipMatch'), () => { toggleMatch(selection, file.path, index); draw(); }, 'sr-skip')
      : null;
    return h('div', { class: 'sr-item' + (off ? ' sr-off' : ''), role: 'listitem' }, open, skip);
  }

  function fileBlock(file) {
    const open = !collapsed.has(file.path);
    const off = previewing() && fileOff(selection, file.path);
    const check = previewing() ? h('input', { type: 'checkbox', class: 'sr-check', 'aria-label': t('sr_includeFile', { path: file.path }), onchange: () => { toggleFile(selection, file.path); draw(); } }) : null;
    if (check) check.checked = !off;
    const head = h('div', { class: 'sr-file' + (off ? ' sr-off' : '') },
      h('button', {
        type: 'button', class: 'sr-file-main', 'aria-expanded': String(open), 'aria-label': t(open ? 'sr_collapse' : 'sr_expand', { path: file.path }), title: file.path,
        onclick: () => { if (!collapsed.delete(file.path)) collapsed.add(file.path); draw(); },
      }, icon(open ? 'down' : 'right'), h('span', { class: 'sr-name', text: nameOf(file.path) }), h('span', { class: 'sr-dir', text: dirOf(file.path).replace(/\/$/, '') })),
      h('span', { class: 'tab-badge', text: String(previewing() ? chosenIn(selection, file) : file.count) }),
      check);
    const block = h('div', { class: 'sr-group', role: 'listitem' }, head);
    if (!open) return block;
    const limit = expanded.has(file.path) ? file.matches.length : SHOWN_PER_FILE;
    block.append(...file.matches.slice(0, limit).map((match, index) => matchRow(file, match, index)));
    const hidden = file.matches.length - limit;
    if (hidden > 0) {
      block.append(h('button', { type: 'button', class: 'sr-more', text: count('sr_more', file.count - limit), onclick: () => { expanded.add(file.path); draw(); } }));
    } else if (file.count > file.matches.length) {
      block.append(h('p', { class: 'sr-more muted', text: count('sr_more', file.count - file.matches.length) }));
    }
    return block;
  }

  function draw() {
    if (dead) return;
    drawStatus();
    const shown = result && !failure ? result : null;
    const skipped = shown ? shown.skipped.large + shown.skipped.binary : 0;
    notes.replaceChildren(...[
      shown?.timedOut ? h('p', { class: 'sr-note sr-warn', text: t('sr_timedOut') }) : shown?.truncated ? h('p', { class: 'sr-note sr-warn', text: t('sr_truncated') }) : null,
      skipped ? h('p', { class: 'sr-note', text: t('sr_skipped', { n: skipped }) }) : null,
    ].filter(Boolean));
    // The row that had the focus is rebuilt: put it back where it was.
    const active = document.activeElement;
    const at = list.contains(active) ? [...list.querySelectorAll('button, input')].indexOf(active) : -1;
    const top = list.scrollTop;
    list.replaceChildren(...(shown ? shown.files.map(fileBlock) : []));
    list.scrollTop = top;
    if (at >= 0) [...list.querySelectorAll('button, input')][at]?.focus({ preventScroll: true });
  }

  // ---- replacing ----
  async function replaceAll() {
    if (!previewing() || replacingNow) return;
    const { asked: body, files } = result;
    const targets = replaceTargets(selection, files);
    const picked = chosen(selection, files);
    if (!targets.length) return;
    const partial = result.truncated ? ' ' + t('sr_confirmPartial') : '';
    const ok = await ctx.ui.confirm({
      title: t(picked.matches === 1 ? 'sr_confirmTitle1' : 'sr_confirmTitle', { n: picked.matches.toLocaleString(ctx.lang), files: count('sr_files', picked.files) }),
      body: t(body.replace ? 'sr_confirmBody' : 'sr_confirmDelete', { from: body.query, to: body.replace }) + partial,
      okLabel: t('sr_toggleReplace'),
      danger: true,
    });
    if (!ok || dead) return;
    replacingNow = true;
    drawStatus();
    let done = null;
    try {
      const { include, ...what } = body;
      done = await ctx.api.post('git/replace', { ws: ctx.workspace.id, ...what, files: targets });
    } catch (e) {
      ctx.ui.toast(failureText(e), 'error');
    }
    replacingNow = false;
    if (dead) return;
    if (done) {
      const left = done.skipped.length;
      if (done.replaced) ctx.ui.toast(t(done.replaced === 1 ? 'sr_replaced1' : 'sr_replaced', { n: done.replaced.toLocaleString(ctx.lang), files: count('sr_files', done.files.length) }));
      if (left) ctx.ui.toast(count('sr_notReplaced', left), 'error');
      refreshEditors(done.files.map((f) => f.path));
    }
    run({ force: true });
  }

  // An editor tab showing a rewritten file reads it again; one with unsaved work is named.
  async function refreshEditors(paths) {
    const base = (ctx.workspace.path || '').replace(/\/$/, '');
    for (const path of paths) {
      const rel = relative(base + '/' + path);
      if (rel === null) continue;
      if ((await diskChanged(rel)) === 'unsaved') ctx.ui.toast(t('sr_unsavedOpen', { name: nameOf(path) }), 'error');
    }
  }

  // ---- events ----
  queryInput.addEventListener('input', () => { fields.query = queryInput.value; later(); });
  replaceInput.addEventListener('input', () => { fields.replace = replaceInput.value; later(); });
  includeInput.addEventListener('input', () => { fields.include = includeInput.value; later(); });
  for (const input of [queryInput, replaceInput, includeInput]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); run({ force: true }); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('button')?.focus(); }
      else if (e.key === 'Escape' && input.value) { e.stopPropagation(); } // clears the field, not the panel
    });
  }
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...list.querySelectorAll('.sr-file-main, .sr-match, button.sr-more')];
    const at = rows.indexOf(e.target.closest('.sr-file-main, .sr-match, button.sr-more'));
    if (at < 0) return;
    e.preventDefault();
    const next = rows[at + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) next.focus();
    else if (e.key === 'ArrowUp') queryInput.focus();
  });

  bind(firstCtx);

  return {
    update: bind,
    shown() {
      if (!form.hidden) { queryInput.focus({ preventScroll: true }); queryInput.select(); }
      // Files change under an open panel: what is listed may be stale.
      if (asked) run({ force: true });
    },
    destroy() {
      dead = true;
      seq += 1;
      clearTimeout(timer);
      root.remove();
    },
  };
}

export default {
  id: 'search',
  title: (t) => t('sr_title'),
  icon: 'i-search',
  where: 'right',
  strings,
  mount,
};
