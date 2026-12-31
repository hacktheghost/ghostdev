// The differences between two members of a fan-out, or one member against the base: which
// member touched each file, and the two diffs side by side, drawn by the app's diff renderer.
import { h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import { get } from '../core/api.js';
import { addStrings, t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { renderBody } from '../diff/body.js';
import { cleanLine, contextFromFullDiff, countChanges, digits, findGaps, markPairs, oneSided, widestColumns } from '../diff/model.js';
import { langOf } from '../diff/highlight.js';
import diffStrings from '../panels/changes.i18n.js';
import { compareMatrix, sameChange } from './model.js';
import { isShown, stateBlock, button } from './ui.js';

addStrings(diffStrings);

const BASE = 'base';
const COLOUR_LINES = 6000;

function buildModel(data) {
  const hunks = data.hunks.map((hunk, index) => ({ ...hunk, index, lines: hunk.lines.map(cleanLine) }));
  for (const hunk of hunks) markPairs(hunk.lines);
  return {
    hunks,
    gaps: findGaps(hunks, { whole: ['added', 'deleted', 'untracked'].includes(data.status) }),
    digits: digits(hunks),
    cols: widestColumns(hunks),
    oneSided: oneSided(hunks),
    counts: countChanges(hunks),
    lines: hunks.reduce((n, hunk) => n + hunk.lines.length, 0),
  };
}

// One side: a header saying whose change it is, and its diff of the selected file.
function createPane(onPick) {
  const name = h('h3', { class: 'or-pane-name' });
  const counts = h('span', { class: 'or-pane-counts' });
  const add = h('span', { class: 'add' });
  const del = h('span', { class: 'del' });
  counts.append(add, del);
  const pick = button(t('or_pickShort'), () => onPick(), { kind: 'or-mini' });
  const head = h('header', { class: 'or-pane-head' }, name, counts, h('span', { class: 'spacer' }), pick);
  const scroll = h('div', { class: 'df-scroll', tabindex: '0', role: 'region' });
  const el = h('section', { class: 'or-pane' }, head, h('div', { class: 'df' }, scroll));
  let body = null;
  let signature = null;

  function teardown() {
    body?.destroy();
    body = null;
  }
  function message(text, kind = 'empty', actions = []) {
    teardown();
    scroll.classList.add('df-scroll-state');
    scroll.replaceChildren(stateBlock(text, { kind, actions }));
    add.textContent = del.textContent = '';
  }

  return {
    el, pick,
    title(text, label) {
      setText(name, text);
      setAttr(name, 'title', text);
      setAttr(scroll, 'aria-label', label || text);
    },
    message(text, kind, actions) {
      const sig = 'm:' + text;
      if (signature === sig) return;
      signature = sig;
      message(text, kind, actions);
    },
    // `target` names the file and side; a redraw happens only when the diff itself changed.
    show(target, data, { split, wrap, full }) {
      const sig = JSON.stringify([target, split, wrap, data]);
      if (signature === sig) return;
      const sameFile = signature?.startsWith(JSON.stringify([target]).slice(0, -1));
      const top = sameFile ? scroll.scrollTop : 0;
      const left = sameFile ? scroll.scrollLeft : 0;
      signature = sig;
      if (data.tooLarge) return message(t('df_tooLarge'));
      if (data.binary) return message(t('df_binary'));
      if (data.directory) return message(t('df_nestedRepo'));
      if (!data.hunks?.length) {
        return message(t(data.status === 'added' || data.status === 'untracked' || data.status === 'deleted' ? 'df_emptyFile'
          : data.status === 'renamed' ? 'df_renamed' : data.status === 'unchanged' ? 'or_unchanged' : 'df_metaOnly'));
      }
      teardown();
      const model = buildModel(data);
      add.textContent = '+' + model.counts.add;
      del.textContent = '−' + model.counts.del;
      scroll.classList.remove('df-scroll-state');
      scroll.replaceChildren();
      body = renderBody(scroll, model, {
        layout: split && !model.oneSided ? 'split' : 'unified',
        wrap,
        syntax: model.lines <= COLOUR_LINES,
        words: true,
        lang: langOf(data.path),
        t: (key) => t(key),
        label: t('df_label', { path: data.path }),
        hunkActions: null,
        decorate: null,
        context: () => full().then(contextFromFullDiff),
        onExpandError: () => toast(t('df_expandFailed'), 'error'),
      });
      scroll.scrollTop = top;
      scroll.scrollLeft = left;
      return undefined;
    },
    forget() { signature = null; },
    destroy() { teardown(); el.remove(); },
  };
}

/*
 * api: { group() -> the group, members() -> [{id, number, label, short, summary, active}],
 *        base() -> ref, pick(wsId), canPick(wsId) }
 */
export function createDiffSection(container, api) {
  let a = null;
  let b = null;
  let path = null;
  let onlySelected = false;
  let seq = 0;
  let dead = false;
  const cache = new Map(); // ws + path -> diff, dropped when the summary changes
  const summaryKeys = new Map();

  const selectA = h('select', { 'aria-label': t('or_compareLeft') });
  const selectB = h('select', { 'aria-label': t('or_compareRight') });
  const swap = h('button', { type: 'button', class: 'btn or-mini', text: t('or_swap'), onclick: () => { if (a !== BASE) { [a, b] = [b, a]; path = path || null; update(); } } });
  const filter = h('input', { type: 'checkbox' });
  const toolbar = h('div', { class: 'or-diff-bar' },
    h('label', { class: 'or-diff-pick' }, h('span', { class: 'field-label', text: t('or_left') }), selectA),
    swap,
    h('label', { class: 'or-diff-pick' }, h('span', { class: 'field-label', text: t('or_right') }), selectB),
    h('span', { class: 'spacer' }),
    h('label', { class: 'or-check' }, filter, h('span', { text: t('or_onlyTheirs') })));
  const list = h('ul', { class: 'or-files', 'aria-label': t('or_filesTouched') });
  const listNote = h('p', { class: 'muted pad', role: 'status', hidden: true });
  const side = h('div', { class: 'or-files-col' }, listNote, list);
  const panes = h('div', { class: 'or-panes' });
  const same = h('p', { class: 'or-banner', role: 'status', hidden: true, text: t('or_sameChange') });
  const main = h('div', { class: 'or-diff-main' }, same, panes);
  const el = h('div', { class: 'or-diffs' }, toolbar, h('div', { class: 'or-diff-body' }, side, main));
  container.append(el);
  const left = createPane(() => api.pick(a));
  const right = createPane(() => api.pick(b));
  panes.append(left.el, right.el);

  selectA.addEventListener('change', () => { a = selectA.value; if (a === b) b = api.members().find((m) => m.id !== a)?.id || null; update(); });
  selectB.addEventListener('change', () => { b = selectB.value; if (a === b) a = BASE; update(); });
  filter.addEventListener('change', () => { onlySelected = filter.checked; update(); });
  list.addEventListener('keydown', (e) => {
    const items = [...list.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    const next = e.key === 'ArrowDown' || e.key === 'j' ? items[i + 1] : e.key === 'ArrowUp' || e.key === 'k' ? items[i - 1]
      : e.key === 'Home' ? items[0] : e.key === 'End' ? items[items.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.click();
  });

  const fill = (select, options, value) => {
    const sig = JSON.stringify(options);
    if (select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      select.replaceChildren(...options.map(([id, label]) => h('option', { value: id, text: label })));
    }
    if (select.value !== value) select.value = value;
  };

  async function diffOf(member, file, context) {
    const key = member + '\0' + file + '\0' + (context || 3);
    if (cache.has(key)) return cache.get(key);
    const query = { ws: member, path: file, base: api.base() };
    if (context) query.context = context;
    const data = await get('git/diff', query, { timeout: 30000 });
    cache.set(key, data);
    return data;
  }

  async function paintPane(pane, member, file, options, token) {
    const touched = member.summary?.files?.some((f) => f.path === file);
    if (member.summary?.error) return pane.message(member.summary.error, 'error');
    if (!member.summary?.files) return pane.message(t('git_loading'), 'loading');
    if (!touched) return pane.message(t('or_didNotChange', { name: member.label }));
    let data;
    try {
      data = await diffOf(member.id, file);
    } catch (e) {
      if (token === seq && !dead) {
        pane.forget();
        pane.message(e.message, 'error', [button(t('git_retry'), () => { pane.forget(); update(); })]);
      }
      return null;
    }
    if (token !== seq || dead) return null;
    pane.show(member.id + ' ' + file, data, { ...options, full: () => diffOf(member.id, file, 100000) });
    return data;
  }

  let loadingFor = null;
  async function paint(members) {
    const token = ++seq;
    const ma = members.find((m) => m.id === a);
    const mb = members.find((m) => m.id === b);
    const narrow = el.clientWidth < 700;
    const single = a === BASE;
    setClass(panes, 'or-panes' + (single ? ' is-single' : ''));
    left.el.hidden = single;
    const describe = (m) => (m ? m.label : '');
    left.title(describe(ma), t('or_diffOf', { name: describe(ma), path: path || '' }));
    right.title(single ? t('or_baseAndMember', { base: api.base() || t('or_base'), name: describe(mb) }) : describe(mb), t('or_diffOf', { name: describe(mb), path: path || '' }));
    left.pick.hidden = single || !ma || !api.canPick(ma.id);
    right.pick.hidden = !mb || !api.canPick(mb.id);
    if (!path || !mb) {
      same.hidden = true;
      for (const pane of [left, right]) pane.message(t('or_pickFile'));
      return;
    }
    const key = path + ' ' + a + ' ' + b;
    if (loadingFor !== key) { loadingFor = key; same.hidden = true; }
    const options = { split: single && !narrow, wrap: narrow };
    const [da, db] = await Promise.all([single ? null : paintPane(left, ma, path, options, token), paintPane(right, mb, path, options, token)]);
    if (token === seq && !dead) same.hidden = !(da && db && sameChange(da, db));
  }

  function createRow(row) {
    const name = h('span', { class: 'or-file-name' });
    const dir = h('span', { class: 'or-file-dir' });
    const marks = h('span', { class: 'or-file-marks' });
    const main = h('button', { type: 'button', class: 'or-file', onclick: () => { path = main.dataset.path; update(); } }, h('span', { class: 'or-file-text' }, name, dir), marks);
    return { el: h('li', {}, main), main, name, dir, marks };
  }

  function update() {
    if (dead) return;
    const members = api.members();
    // A summary that changed makes that member's cached diffs stale.
    for (const m of members) {
      const sig = JSON.stringify(m.summary?.files || null) + (m.summary?.stamp || '');
      if (summaryKeys.get(m.id) !== sig) {
        summaryKeys.set(m.id, sig);
        for (const key of [...cache.keys()]) if (key.startsWith(m.id + '\0')) cache.delete(key);
      }
    }
    if (a !== BASE && !members.some((m) => m.id === a)) a = members[0]?.id || BASE;
    if (!members.some((m) => m.id === b) || b === a) b = members.find((m) => m.id !== a)?.id || null;
    const memberOptions = members.map((m) => [m.id, m.label]);
    fill(selectA, [[BASE, t('or_baseOption', { base: api.base() || '' })], ...memberOptions], a);
    fill(selectB, memberOptions, b || '');
    swap.disabled = a === BASE;

    const matrix = compareMatrix(members.map((m) => ({ id: m.id, files: m.summary?.files || null })));
    const wanted = onlySelected ? matrix.filter((row) => row.touched.has(a) || row.touched.has(b)) : matrix;
    if (!wanted.some((row) => row.path === path)) {
      path = (wanted.find((row) => row.touched.has(a) && row.touched.has(b)) || wanted.find((row) => row.touched.has(b) || row.touched.has(a)) || wanted[0])?.path || null;
    }
    const pending = members.some((m) => !m.summary?.files && !m.summary?.error);
    listNote.hidden = wanted.length > 0;
    setText(listNote, pending ? t('git_loading') : matrix.length ? t('or_noneForThese') : t('or_noFilesYet'));
    reconcile(list, wanted, (row) => row.path, createRow, (node, row) => {
      const slash = row.path.lastIndexOf('/');
      setText(node.name, row.path.slice(slash + 1));
      setText(node.dir, slash < 0 ? '' : row.path.slice(0, slash + 1));
      node.main.dataset.path = row.path;
      setAttr(node.main, 'aria-current', row.path === path ? 'true' : null);
      const who = members.filter((m) => row.touched.has(m.id));
      setAttr(node.main, 'title', row.path + '\n' + t('or_touchedBy', { names: who.map((m) => m.label).join(', ') }));
      const sig = JSON.stringify([who.map((m) => m.number), a, b, members.length]);
      if (node.sig !== sig) {
        node.sig = sig;
        node.marks.replaceChildren(...members.map((m) => h('span', {
          class: 'or-mark' + (row.touched.has(m.id) ? ' on' : '') + (m.id === a || m.id === b ? ' chosen' : ''),
          text: row.touched.has(m.id) ? String(m.number) : '·',
          'aria-hidden': 'true',
        })));
      }
      setAttr(node.main, 'aria-label', row.path + ', ' + t('or_touchedBy', { names: who.map((m) => m.label).join(', ') }));
    });
    if (isShown(el)) paint(members);
  }

  const resize = new ResizeObserver(() => {
    const narrow = el.clientWidth < 700;
    if (el.dataset.narrow !== String(narrow)) {
      el.dataset.narrow = String(narrow);
      left.forget();
      right.forget();
      update();
    }
  });
  resize.observe(el);

  return {
    el,
    update,
    destroy() {
      dead = true;
      resize.disconnect();
      left.destroy();
      right.destroy();
      el.remove();
    },
  };
}
