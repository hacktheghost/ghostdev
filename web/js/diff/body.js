// Renders hunks into the scroll area: unified, side by side with wrapping (one grid) or side
// by side without (two columns that scroll sideways on their own, one vertical scroll). Rows
// are built in slices and grouped in chunks with content-visibility, so a 20,000-line diff
// stays responsive while find-in-page and copying still work over all of it.

import { h, icon } from './dom.js';
import { diffWords } from './intraline.js';
import { highlight } from './highlight.js';
import { ROW_HEIGHT, chunk, gapLines, splitRows } from './model.js';

const MAX_SHOWN = 5_000;
const STEP = 20;

export const rowOf = new WeakMap();

// The first record whose row is below the top edge of the scroll area (binary search: rows are
// in visual order, and only rendered rows have positions).
export function firstVisibleRecord(scroller, records) {
  const top = scroller.getBoundingClientRect().top;
  let low = 0;
  let high = records.length - 1;
  while (high >= 0 && !records[high].els) high -= 1;
  let found = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (records[mid].els[0].getBoundingClientRect().bottom > top + 2) { found = records[mid]; high = mid - 1; }
    else low = mid + 1;
  }
  return found || records[0] || null;
}

// ---- code cells ----

function spansFor(line, options) {
  const marks = [];
  if (options.words && line.pair) {
    const words = wordSpans(line);
    for (const [a, b] of words) marks.push([a, b, 'df-w']);
  }
  if (options.syntax && options.lang) {
    for (const [a, b, cls] of line.hl || []) marks.push([a, b, 'hl-' + cls]);
  }
  if (line.t !== 'ctx') {
    for (let i = line.text.indexOf('\t'); i >= 0 && i < MAX_SHOWN; i = line.text.indexOf('\t', i + 1)) marks.push([i, i + 1, 'df-tab']);
    const end = line.text.trimEnd().length;
    if (end < line.text.length && line.text.length - end < 200) marks.push([end, line.text.length, 'df-trail']);
  }
  return marks;
}

const wordCache = new WeakMap();
function wordSpans(line) {
  let spans = wordCache.get(line);
  if (spans) return spans;
  const del = line.t === 'del' ? line : line.pair;
  const add = line.t === 'del' ? line.pair : line;
  const diff = diffWords(del.text, add.text);
  wordCache.set(del, diff.a);
  wordCache.set(add, diff.b);
  return wordCache.get(line);
}

// Splits the text at every mark boundary; overlapping marks combine their classes.
function paint(cell, text, marks, limit) {
  const shown = text.length > limit ? text.slice(0, limit) : text;
  if (!marks.length) {
    if (shown) cell.textContent = shown;
    return;
  }
  const cuts = new Set([0, shown.length]);
  for (const [a, b] of marks) {
    if (a < shown.length) cuts.add(a);
    if (b < shown.length) cuts.add(b);
  }
  const points = [...cuts].sort((x, y) => x - y);
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i];
    const to = points[i + 1];
    let cls = '';
    for (const [a, b, name] of marks) if (a <= from && b >= to) cls += (cls ? ' ' : '') + name;
    const piece = shown.slice(from, to);
    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = piece;
      cell.append(span);
    } else {
      cell.append(piece);
    }
  }
}

function codeCell(line, sign, options) {
  const cell = document.createElement('span');
  cell.className = 'df-c';
  if (!line) {
    cell.classList.add('df-none');
    return cell;
  }
  cell.dataset.s = sign;
  paint(cell, line.text, spansFor(line, options), MAX_SHOWN);
  if (line.text.length > MAX_SHOWN) {
    const more = h('button', { type: 'button', class: 'df-more', text: options.t('df_showLine') + ' (' + options.t('df_truncated').replace('{n}', line.text.length - MAX_SHOWN) + ')' });
    more.addEventListener('click', () => {
      cell.textContent = line.text;
    });
    cell.append(more);
  }
  if (!line.text) cell.append(document.createElement('br'));
  // A change that is only in the line ending would otherwise look like no change at all.
  if (line.cr && line.pair && !line.pair.cr) cell.append(h('span', { class: 'df-cr', title: 'CRLF', 'aria-label': 'CRLF' }));
  if (line.noEol) cell.append(h('span', { class: 'df-noeol', 'data-l': options.t('df_noEol'), title: options.t('df_noEol') }));
  return cell;
}

function gutter(number, side) {
  const cell = document.createElement('span');
  cell.className = 'df-n';
  if (number !== null && number !== undefined) {
    cell.dataset.n = number;
    cell.dataset.side = side;
  }
  return cell;
}

const SIGN = { add: '+', del: '−', ctx: ' ' };

function row(cls) {
  const el = document.createElement('div');
  el.className = cls;
  el.setAttribute('role', 'row');
  return el;
}

function unifiedRow(record, options) {
  const { line } = record;
  const el = row('df-l df-' + line.t);
  const numbers = [gutter(line.old, 'old'), gutter(line.new, 'new')];
  el.append(numbers[0], numbers[1], codeCell(line, SIGN[line.t], options));
  if (line.expanded) el.classList.add('df-expanded');
  if (line.region) el.classList.add('df-r-' + line.region);
  rowOf.set(el, record);
  record.els = [el];
  return [el];
}

function splitSide(line, side) {
  if (!line) return 'df-empty';
  if (line.t === 'ctx') return '';
  return side === 'old' ? 'df-del' : 'df-add';
}

// Wrapped side by side: one row holds both sides, so their heights always match.
function pairedRow(record, options) {
  const el = row('df-l df-sp');
  for (const side of ['old', 'new']) {
    const line = side === 'old' ? record.left : record.right;
    const number = line ? (side === 'old' ? line.old : line.new) : null;
    const cls = splitSide(line, side);
    const n = gutter(number, side);
    const code = codeCell(line, line ? SIGN[line.t] : ' ', options);
    if (cls) { n.classList.add(cls); code.classList.add(cls); }
    n.dataset.col = side;
    code.dataset.col = side;
    el.append(n, code);
  }
  if (record.expanded) el.classList.add('df-expanded');
  rowOf.set(el, record);
  record.els = [el];
  return [el];
}

// Unwrapped side by side: one row in each column.
function columnRows(record, options) {
  const els = ['old', 'new'].map((side) => {
    const line = side === 'old' ? record.left : record.right;
    const number = line ? (side === 'old' ? line.old : line.new) : null;
    const el = row(('df-l ' + splitSide(line, side)).trim());
    el.append(gutter(number, side), codeCell(line, line ? SIGN[line.t] : ' ', options));
    if (record.expanded) el.classList.add('df-expanded');
    rowOf.set(el, record);
    return el;
  });
  record.els = els;
  return els;
}

// ---- layout ----

export function recordKeys(record) {
  const keys = [];
  if (record.line) {
    if (record.line.new !== null) keys.push('n:' + record.line.new);
    if (record.line.old !== null) keys.push('o:' + record.line.old);
  } else {
    if (record.right && record.right.new !== null) keys.push('n:' + record.right.new);
    if (record.left && record.left.old !== null) keys.push('o:' + record.left.old);
  }
  return keys;
}

const toRecords = (lines, layout) => (layout === 'split'
  ? splitRows(lines).map((r) => ({ left: r.left, right: r.right }))
  : lines.map((line) => ({ line })));

export function renderBody(scroller, model, options) {
  const { layout, wrap, t } = options;
  const columnsMode = layout === 'split' && !wrap;
  const make = columnsMode ? columnRows : layout === 'split' ? pairedRow : unifiedRow;
  const records = [];
  const queue = [];
  const segments = [];
  let timer = null;
  let dead = false;
  let fullContext = null;
  // Hidden lines the user opened, by old line number: edits to the file do not move those.
  const opened = [];
  const listeners = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    listeners.push(() => target.removeEventListener(type, fn, opts));
  };

  const content = h('div', { class: 'df-content df-' + layout + (wrap ? ' df-wrap' : '') });
  content.style.setProperty('--gw', (model.digits + 2) + 'ch');
  content.style.setProperty('--cols', String(model.cols + 4));
  content.setAttribute('role', 'table');
  content.setAttribute('aria-label', options.label);

  // Columns: `roots` are the containers each segment is split across.
  let roots = [content];
  let bars = null;
  if (columnsMode) {
    const sides = ['old', 'new'].map((side) => {
      const column = h('div', { class: 'df-side df-side-' + side, 'data-col': side });
      const inner = h('div', { class: 'df-side-inner' });
      column.append(inner);
      content.append(column);
      return { column, inner };
    });
    roots = sides.map((s) => s.inner);
    bars = h('div', { class: 'df-bars', hidden: true });
    let syncing = false;
    const link = (source, target) => on(source, 'scroll', () => {
      if (syncing) return;
      syncing = true;
      target.scrollLeft = source.scrollLeft;
      syncing = false;
    }, { passive: true });
    for (const { column } of sides) {
      const bar = h('div', { class: 'df-bar', tabindex: '-1' }, h('div', { class: 'df-bar-size' }));
      bars.append(bar);
      link(column, bar);
      link(bar, column);
    }
    bars.style.setProperty('--gw', (model.digits + 2) + 'ch');
    bars.style.setProperty('--cols', String(model.cols + 4));
  }
  scroller.replaceChildren(content, ...(bars ? [bars] : []));

  // ---- segments ----
  const gapsByIndex = new Map(model.gaps.map((g) => [g.at, { ...g }]));

  function hunkHead(hunk) {
    if (!hunk.header) return roots.map(() => h('div', { hidden: true }));
    const match = /^(@@[^@]*@@)\s?(.*)$/.exec(hunk.header || '');
    const range = h('span', { class: 'df-hh-range', text: match ? match[1] : hunk.header });
    const fn = h('span', { class: 'df-hh-fn', text: match ? match[2] : '' });
    const tools = h('span', { class: 'df-hh-actions' }, ...(options.hunkActions ? options.hunkActions(hunk) : []));
    if (columnsMode) {
      return [
        h('div', { class: 'df-hh', 'data-hunk': hunk.index }, h('span', { class: 'df-hh-stick' }, range, fn)),
        h('div', { class: 'df-hh', 'data-hunk': hunk.index }, h('span', { class: 'df-hh-stick df-hh-end' }, tools)),
      ];
    }
    return [h('div', { class: 'df-hh', 'data-hunk': hunk.index }, h('span', { class: 'df-hh-stick' }, range, fn), tools)];
  }

  model.hunks.forEach((hunk, i) => {
    const gap = gapsByIndex.get(i);
    if (gap) segments.push({ type: 'gap', gap });
    segments.push({ type: 'hunk', hunk, records: toRecords(hunk.lines, layout) });
  });
  const tail = gapsByIndex.get(model.hunks.length);
  if (tail) segments.push({ type: 'gap', gap: tail });

  for (const segment of segments) {
    if (segment.type === 'gap') {
      segment.els = expander(segment);
      roots.forEach((root, k) => root.append(segment.els[k]));
      continue;
    }
    const heads = hunkHead(segment.hunk);
    segment.boxes = roots.map((root, k) => {
      const box = h('div', { class: 'df-seg' });
      const body = h('div', { class: 'df-seg-body', role: 'rowgroup' });
      box.append(heads[k], body);
      root.append(box);
      return { box, body, head: heads[k] };
    });
    for (const rows of chunk(segment.records)) queue.push({ segment, rows });
    records.push(...segment.records);
    for (const record of segment.records) record.segment = segment;
  }

  // Wrapped lines are taller: estimate from their length, so the scrollbar does not jump as
  // chunks get drawn. Two gutters (one per side when split) plus the sign take some width.
  let perRow = 0;
  function visualRows(list) {
    if (!options.wrap) return list.length;
    if (!perRow) {
      const char = 7.2; // 12px monospace
      const gutters = (model.digits + 2) * (layout === 'split' ? 1 : 2) + 3;
      perRow = Math.max(12, Math.floor(scroller.clientWidth / (layout === 'split' ? 2 : 1) / char) - gutters);
    }
    const length = (record) => Math.max(record.line?.text.length || 0, record.left?.text.length || 0, record.right?.text.length || 0);
    return list.reduce((n, record) => n + Math.max(1, Math.ceil(length(record) / perRow)), 0);
  }

  function chunkElement(count) {
    const el = h('div', { class: 'df-chunk' });
    // Height only: the single-value shorthand would also give skipped chunks that width.
    // The row height depends on the pointer (taller for fingers), so let CSS do the sum.
    el.style.containIntrinsicHeight = 'auto calc(' + count + ' * var(--diff-line))';
    return el;
  }

  // Colouring runs in order so block comments carry across rows.
  function colour(segment) {
    if (segment.coloured || !options.syntax || !options.lang) return;
    segment.coloured = true;
    const state = { old: false, new: false };
    for (const line of segment.lines || segment.hunk.lines) {
      const side = line.t === 'del' ? 'old' : 'new';
      const result = highlight(line.text, options.lang, state[side]);
      state[side] = result.block;
      if (line.t === 'ctx') state.old = result.block;
      line.hl = result.spans;
    }
  }

  function renderRows(list) {
    const rows = visualRows(list);
    const chunks = roots.map(() => chunkElement(rows));
    for (const record of list) {
      const els = make(record, options);
      els.forEach((el, k) => chunks[k].append(el));
      if (options.decorate) options.decorate(record, api);
    }
    return chunks;
  }

  function renderNext() {
    const job = queue.shift();
    if (!job) return false;
    colour(job.segment);
    const chunks = renderRows(job.rows);
    chunks.forEach((el, k) => job.segment.boxes[k].body.append(el));
    return true;
  }

  function pump(deadline) {
    timer = null;
    if (dead) return;
    const start = performance.now();
    // Stay well under a long task even when the idle period offers more.
    while (queue.length && performance.now() - start < 8 && (!deadline || deadline.didTimeout || deadline.timeRemaining() > 2)) renderNext();
    if (queue.length) schedule();
    else done();
  }

  function schedule() {
    if (timer !== null || dead) return;
    timer = window.requestIdleCallback ? window.requestIdleCallback(pump, { timeout: 120 }) : setTimeout(pump, 16);
  }

  function done() {
    updateBars();
    options.onRendered?.();
  }

  function flush() {
    while (queue.length) renderNext();
    done();
  }

  // Renders until the record exists on screen.
  function ensure(record) {
    let guard = queue.length;
    while (!record.els && guard >= 0 && renderNext()) guard -= 1;
    return record.els || null;
  }

  // Also a screenful after it: scrolling to a line stops short if nothing follows it yet.
  function ensureView(record) {
    const els = ensure(record);
    while (els && queue.length && content.getBoundingClientRect().bottom < els[0].getBoundingClientRect().top + scroller.clientHeight) renderNext();
    return els;
  }

  function ensureHunk(index) {
    const segment = segments.find((s) => s.type === 'hunk' && s.hunk.index === index);
    if (!segment) return null;
    while (queue.length && queue.some((job) => job.segment === segment)) renderNext();
    const first = segment.records[0];
    if (first) ensureView(first);
    return segment;
  }

  function updateBars() {
    // Sticky gutters cost layout on every row, so only when there is something to scroll past.
    content.classList.toggle('df-hscroll', !options.wrap && content.scrollWidth > scroller.clientWidth + 1);
    if (!bars) return;
    const column = content.querySelector('.df-side');
    bars.hidden = !column || [...content.querySelectorAll('.df-side')].every((c) => c.scrollWidth <= c.clientWidth + 1);
  }

  // ---- hidden unchanged lines ----
  function expander(segment) {
    const { gap } = segment;
    const first = gap.at === 0;
    const last = gap.at === model.hunks.length;
    const bar = h('div', { class: 'df-x' });
    const controls = h('span', { class: 'df-x-controls' });
    bar.append(controls);
    const paintControls = () => {
      const buttons = [];
      const add = (label, direction, amount, ico) => buttons.push(h('button', { type: 'button', class: 'df-x-btn', onclick: () => expand(segment, direction, amount) }, ico ? icon(ico) : null, h('span', { text: label })));
      const known = gap.count !== null;
      if (known && gap.count <= STEP) {
        add(t(gap.count === 1 ? 'df_hidden1' : 'df_hidden').replace('{n}', gap.count), 'all', gap.count, 'collapse');
      } else {
        if (!first) add(t('df_expandDown').replace('{n}', STEP), 'down', STEP, 'arrowDown');
        if (!last) add(t('df_expandUp').replace('{n}', STEP), 'up', STEP, 'arrowUp');
        add(known ? t('df_expandAll').replace('{n}', gap.count) : t('df_expandMore'), known ? 'all' : 'down', known ? gap.count : STEP * 5, null);
      }
      controls.replaceChildren(...buttons);
    };
    segment.repaint = paintControls;
    paintControls();
    if (!columnsMode) return [bar];
    return [bar, h('div', { class: 'df-x df-x-blank' })];
  }

  async function expand(segment, direction, amount) {
    const { gap } = segment;
    const focused = segment.els[0].contains(document.activeElement);
    let context;
    try {
      context = await (fullContext ||= options.context());
    } catch (e) {
      fullContext = null;
      options.onExpandError?.(e);
      return;
    }
    if (dead) return;
    if (gap.count === null) gap.count = Math.max(0, context.total - gap.newStart + 1);
    const take = Math.min(amount, gap.count);
    const from = direction === 'up' ? gap.newStart + gap.count - take : gap.newStart;
    const lines = gapLines(gap, from, from + take - 1, context.byNew);
    for (const line of lines) line.expanded = true;
    flush();
    const at = segments.indexOf(segment);
    // Downward continues the hunk above; upward and the region before the first hunk go on top
    // of the hunk below.
    const above = direction !== 'up' && at > 0 ? segments[at - 1] : null;
    const host = above || segments[at + 1];
    const added = toRecords(lines, layout);
    for (const record of added) { record.segment = host; record.expanded = true; }
    if (options.syntax && options.lang) {
      let block = false;
      for (const line of lines) {
        const result = highlight(line.text, options.lang, block);
        block = result.block;
        line.hl = result.spans;
      }
    }
    if (lines.length) {
      const chunks = renderRows(added);
      if (above) {
        chunks.forEach((el, k) => above.boxes[k].body.append(el));
        const index = records.indexOf(above.records[above.records.length - 1]);
        records.splice(index + 1, 0, ...added);
        above.records.push(...added);
      } else {
        chunks.forEach((el, k) => host.boxes[k].body.prepend(el));
        const index = records.indexOf(host.records[0]);
        records.splice(Math.max(0, index), 0, ...added);
        host.records.unshift(...added);
      }
    }
    if (lines.length) opened.push({ from: gap.oldStart + (from - gap.newStart), count: take });
    if (direction !== 'up') { gap.newStart += take; gap.oldStart += take; }
    gap.count -= take;
    if (gap.count <= 0 || !lines.length) {
      for (const el of segment.els) el.remove();
      segments.splice(at, 1);
    } else {
      segment.repaint();
    }
    options.onExpanded?.(added);
    if (focused) {
      const next = segment.els[0].isConnected ? segment.els[0].querySelector('button') : added[0]?.els?.[0];
      if (next?.focus) next.focus({ preventScroll: true });
      else scroller.focus({ preventScroll: true });
    }
  }

  // ---- extra rows (review notes and their editor) ----
  // Placed after a record; in two-column mode the other column gets a spacer of equal height.
  function insertAfter(record, side, element) {
    const els = ensure(record);
    if (!els) return () => {};
    if (!columnsMode) {
      const wrapper = h('div', { class: 'df-extra' + (layout === 'split' ? ' df-extra-' + side : '') }, element);
      let anchor = els[0];
      while (anchor.nextElementSibling?.classList.contains('df-extra')) anchor = anchor.nextElementSibling;
      anchor.after(wrapper);
      return () => wrapper.remove();
    }
    const k = side === 'old' ? 0 : 1;
    const wrapper = h('div', { class: 'df-extra' }, element);
    const spacer = h('div', { class: 'df-extra df-spacer', 'aria-hidden': 'true' });
    for (const [el, node] of [[els[k], wrapper], [els[1 - k], spacer]]) {
      let anchor = el;
      while (anchor.nextElementSibling?.classList.contains('df-extra')) anchor = anchor.nextElementSibling;
      anchor.after(node);
    }
    const observer = new ResizeObserver(() => { spacer.style.height = wrapper.offsetHeight + 'px'; });
    observer.observe(wrapper);
    return () => {
      observer.disconnect();
      wrapper.remove();
      spacer.remove();
    };
  }

  // Opens again what was open before the diff was redrawn.
  async function open(ranges) {
    const end = (gap) => (gap.count === null ? Infinity : gap.oldStart + gap.count - 1);
    for (const range of ranges) {
      const to = range.from + range.count - 1;
      const segment = segments.find((s) => s.type === 'gap' && range.from <= end(s.gap) && to >= s.gap.oldStart);
      if (!segment || dead) continue;
      const { gap } = segment;
      // Lines that hang from the hunk below stay at the bottom of their gap.
      if (to >= end(gap) && range.from > gap.oldStart) await expand(segment, 'up', end(gap) - range.from + 1);
      else await expand(segment, 'down', to - gap.oldStart + 1);
    }
  }

  const api = {
    records,
    opened: () => opened.slice(),
    open,
    content,
    columnsMode,
    layout,
    flush,
    ensure,
    ensureView,
    ensureHunk,
    insertAfter,
    pending: () => queue.length,
    updateBars,
    hunkCount: () => segments.filter((s) => s.type === 'hunk').length,
    destroy() {
      dead = true;
      if (timer !== null) {
        if (window.cancelIdleCallback) window.cancelIdleCallback(timer);
        else clearTimeout(timer);
      }
      resize.disconnect();
      for (const off of listeners) off();
    },
  };

  const resize = new ResizeObserver(() => updateBars());
  resize.observe(scroller);

  // Enough rows for two screens now, the rest while the browser is idle.
  const firstRows = Math.ceil((scroller.clientHeight || 600) / ROW_HEIGHT) * 2;
  let drawn = 0;
  while (queue.length && drawn < firstRows) {
    drawn += queue[0].rows.length;
    renderNext();
  }
  if (queue.length) schedule();
  else done();
  return api;
}
