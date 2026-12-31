// Selecting and copying terminal text with a finger: a finger that rests on a word selects it,
// dragging extends the selection, two handles adjust it, and a bar offers Copy, Select all and
// Paste. A tap elsewhere puts it away.
//
// The selection is xterm's, not tmux's copy mode, although tmux owns the mouse: it works the
// same in every program and with every terminal backend; it sends nothing to the program, so
// other screens on the same session do not move and what is typed next is not taken by copy
// mode; and it can be adjusted, which tmux's own drag (copied on release) cannot. The price:
// it covers what is on the screen, not the history above it, which has to be scrolled to.
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { tick } from '../core/haptics.js';
import { extend, goesOn, moveEnd, placeBar, textOf, wordAt } from './select-model.js';
import { pasteInto } from './keybar.js';

const CSS = `
.gd-sel-handle{position:fixed;z-index:21;width:44px;height:44px;margin:0;padding:0;border:0;background:none;touch-action:none;-webkit-tap-highlight-color:transparent}
.gd-sel-handle::before{content:"";position:absolute;top:0;width:20px;height:20px;background:#fcedb1;box-shadow:0 0 0 2px #1d1b12,0 2px 6px rgba(0,0,0,.6)}
.gd-sel-handle[data-end="from"]::before{right:0;border-radius:10px 0 10px 10px}
.gd-sel-handle[data-end="to"]::before{left:0;border-radius:0 10px 10px 10px}
.gd-sel-bar{position:fixed;z-index:22;display:flex;max-width:calc(100vw - 16px);border:1px solid #41454e;border-radius:10px;background:#1f2228;box-shadow:0 6px 20px rgba(0,0,0,.55);overflow:hidden}
.gd-sel-bar button{min-width:44px;height:44px;padding:0 14px;border:0;background:none;color:#e6e7ea;font:14px/1.2 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;white-space:nowrap;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
.gd-sel-bar button+button{border-left:1px solid #41454e}
.gd-sel-bar button:active{background:#2a2d34}
.gd-sel-bar button:focus-visible{outline:2px solid #fcedb1;outline-offset:-3px}
.gd-sel-handle[hidden],.gd-sel-bar[hidden]{display:none}
.xterm{-webkit-touch-callout:none}`;

export function createSelection({ term, win }) {
  const doc = win.document;
  let range = null;      // on the buffer; null: nothing selected
  let word = null;       // what the finger first took
  let text = '';         // to copy: what the selection held when the user last touched it
  let raw = '';          // the same as xterm tells it, to notice when the screen changes under it
  let highlighted = false;
  let own = false;       // xterm's selection event is of our making
  let busy = false;      // a finger is moving it

  const style = doc.createElement('style');
  style.textContent = CSS;
  doc.head.append(style);
  const button = (key, run) => {
    const el = doc.createElement('button');
    el.type = 'button';
    el.dataset.text = key;
    el.addEventListener('click', run);
    return el;
  };
  const bar = doc.createElement('div');
  bar.className = 'gd-sel-bar';
  bar.setAttribute('role', 'toolbar');
  bar.hidden = true;
  const handles = ['from', 'to'].map((end) => {
    const el = doc.createElement('div');
    el.className = 'gd-sel-handle';
    el.dataset.end = end;
    el.setAttribute('aria-hidden', 'true');
    el.hidden = true;
    return el;
  });
  bar.append(button('copy', copy), button('selectAll', all), button('paste', () => { dismiss(); pasteInto({ term }); }));
  // Neither takes the focus: the phone's keyboard stays open or closed, as it was.
  for (const el of [bar, ...handles]) for (const type of ['pointerdown', 'mousedown']) el.addEventListener(type, (e) => { e.preventDefault(); e.stopPropagation(); });
  doc.body.append(...handles, bar);

  const grid = () => {
    const box = (term.element.querySelector('.xterm-screen') || term.element).getBoundingClientRect();
    return { box, w: box.width / term.cols, h: box.height / term.rows, top: term.buffer.active.viewportY };
  };
  function position(x, y) {
    const { box, w, h, top } = grid();
    const column = Math.max(0, Math.min(term.cols - 1, Math.floor((x - box.left) / w)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor((y - box.top) / h)));
    return (top + row) * term.cols + column;
  }

  const cellsOf = (row, from = 0, to = term.cols) => {
    const line = term.buffer.active.getLine(row);
    if (!line) return null;
    const cells = [];
    for (let i = from; i < to; i++) { const cell = line.getCell(i); cells.push(cell ? cell.getChars() || (cell.getWidth() ? ' ' : '') : ' '); }
    return cells;
  };
  const continued = (row) => {
    const next = term.buffer.active.getLine(row + 1);
    return !!next && (next.isWrapped || goesOn(cellsOf(row), cellsOf(row + 1)));
  };
  function read({ from, to }) {
    const rows = [], cols = term.cols, end = Math.floor((to - 1) / cols);
    for (let row = Math.floor(from / cols); row <= end; row++) {
      const start = row * cols;
      rows.push({ cells: cellsOf(row, Math.max(0, from - start), Math.min(cols, to - start)) || [], on: row < end && continued(row) });
    }
    return textOf(rows);
  }

  // The theme's own highlight is made for a mouse: too faint to see beside a finger.
  let colours = null;
  function brighten(on) {
    const theme = term.options.theme;
    if (!theme || on === !!colours) return;
    if (on) colours = { selectionBackground: theme.selectionBackground, selectionForeground: theme.selectionForeground };
    term.options.theme = { ...theme, ...(on ? { selectionBackground: '#fcedb1', selectionForeground: '#1d1b12' } : colours) };
    if (!on) colours = null;
  }

  function show(next) {
    range = next;
    brighten(true);
    own = true;
    term.select(range.from % term.cols, Math.floor(range.from / term.cols), range.to - range.from);
    own = false;
    highlighted = true;
    raw = term.getSelection();
    text = read(range);
    draw();
  }

  function draw() {
    const { box, w, h, top } = grid();
    const at = (pos) => ({ x: box.left + (pos % term.cols) * w, y: box.top + (Math.floor(pos / term.cols) - top) * h });
    const from = at(range.from), last = at(range.to - 1);
    const points = [{ x: from.x, y: from.y + h }, { x: last.x + w, y: last.y + h }];
    handles.forEach((el, i) => {
      const { x, y } = points[i];
      el.hidden = !highlighted || y < box.top + h / 2 || y > box.bottom + h / 2;
      el.style.left = (i ? x : x - 44) + 'px';
      el.style.top = y + 'px';
    });
    bar.hidden = busy;
    if (busy) return;
    for (const el of bar.children) el.textContent = t(el.dataset.text);
    bar.setAttribute('aria-label', t('term_selection'));
    const oneRow = Math.floor(range.from / term.cols) === Math.floor((range.to - 1) / term.cols);
    const { x, y } = placeBar({
      top: Math.max(box.top, from.y), bottom: Math.min(box.bottom, last.y + h), left: oneRow ? from.x : box.left, right: oneRow ? last.x + w : box.right,
      width: bar.offsetWidth, height: bar.offsetHeight, viewWidth: win.innerWidth, viewHeight: win.innerHeight,
    });
    bar.style.left = x + 'px';
    bar.style.top = y + 'px';
  }

  function clearHighlight() {
    own = true;
    term.clearSelection();
    own = false;
    brighten(false);
    highlighted = false;
  }
  function dismiss() {
    if (!range) return;
    range = word = null;
    busy = false;
    clearHighlight();
    text = '';
    bar.hidden = true;
    for (const el of handles) el.hidden = true;
  }

  async function copy() {
    const taken = text;
    dismiss();
    if (!taken) return;
    try {
      await win.navigator.clipboard.writeText(taken);
      toast(t('copied'));
    } catch (e) {
      copyWithToast(taken); // plain HTTP, or the browser wants the page itself to ask
    }
  }
  function all() {
    const buffer = term.buffer.active;
    let end = buffer.length;
    while (end > 1 && !buffer.getLine(end - 1).translateToString(true)) end--;
    show({ from: 0, to: end * term.cols });
  }

  // New output moved or replaced what was selected: the highlight would lie. What the user
  // selected can still be copied.
  term.onRender?.(() => {
    if (!range || busy) return;
    if (highlighted && term.getSelection() !== raw) { clearHighlight(); draw(); }
  });
  term.onScroll?.(() => { if (range && !busy) draw(); });
  // Typing, or the program taking the mouse, clears xterm's selection.
  term.onSelectionChange?.(() => { if (range && !own && !term.hasSelection()) dismiss(); });
  term.onResize?.(dismiss);

  for (const el of handles) {
    let grab = null;
    el.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (e.touches.length !== 1 || !range) return;
      const { w, h } = grid();
      const box = el.getBoundingClientRect();
      const end = el.dataset.end;
      // The finger holds the handle, under the text: what moves is the cell the handle points at.
      const x = end === 'from' ? box.right + w / 2 : box.left - w / 2;
      grab = { end, dx: x - e.touches[0].clientX, dy: box.top - h / 2 - e.touches[0].clientY };
      busy = true;
      bar.hidden = true;
    }, { passive: false });
    el.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (!grab || !range) return;
      const next = moveEnd(range, grab.end, position(e.touches[0].clientX + grab.dx, e.touches[0].clientY + grab.dy));
      grab.end = next.end;
      if (next.from !== range.from || next.to !== range.to) show({ from: next.from, to: next.to });
    }, { passive: false });
    const drop = (e) => { e.preventDefault(); grab = null; busy = false; if (range) draw(); };
    el.addEventListener('touchend', drop);
    el.addEventListener('touchcancel', drop);
  }

  return {
    active: () => !!range,
    /** The finger rested: the word under it. */
    begin(x, y) {
      const at = position(x, y), cols = term.cols;
      let first = Math.floor(at / cols), last = first;
      if (!cellsOf(first)) return;
      // A word broken at the edge of the screen is one word.
      while (first > 0 && last - first < 20 && continued(first - 1)) first--;
      while (last - first < 40 && continued(last)) last++;
      const cells = [];
      for (let row = first; row <= last; row++) cells.push(...cellsOf(row));
      const [a, b] = wordAt(cells, at - first * cols);
      word = { from: first * cols + a, to: first * cols + b };
      busy = true;
      show(word);
      tick(12);
    },
    /** The same finger, dragged. */
    drag(x, y) {
      if (!word) return;
      const next = extend(word, position(x, y));
      if (next.from !== range.from || next.to !== range.to) show(next);
    },
    end() { busy = false; word = null; if (range) draw(); },
    dismiss,
  };
}
