import test from 'node:test';
import assert from 'node:assert/strict';
import { altIsSound, guardAltBuffer } from '../alt-buffer.js';

// The parts of xterm.js 5.x that matter, as they are in ttyd 1.7.7's page: the ring of lines and
// Buffer.resize(), whose limit does not shrink while the list is empty.
class Ring {
  constructor(max) { this.max = max; this.array = new Array(max); this.start = 0; this.length = 0; }
  at(i) { return (this.start + i) % this.max; }
  get maxLength() { return this.max; }
  set maxLength(max) {
    if (max === this.max) return;
    const next = new Array(max);
    for (let i = 0; i < Math.min(max, this.length); i++) next[i] = this.array[this.at(i)];
    this.array = next; this.max = max; this.start = 0;
  }
  get(i) { return this.array[this.at(i)]; }
  push(x) { this.array[this.at(this.length)] = x; if (this.length === this.max) this.start = (this.start + 1) % this.max; else this.length++; }
  pop() { return this.array[this.at(this.length-- - 1)]; }
  trimStart(n) { this.start += n; this.length -= n; }
  splice(at, remove, ...add) {
    for (let i = at; i < this.length - remove; i++) this.array[this.at(i)] = this.array[this.at(i + remove)];
    this.length -= remove;
    for (let i = this.length - 1; i >= at; i--) this.array[this.at(i + add.length)] = this.array[this.at(i)];
    add.forEach((x, i) => { this.array[this.at(at + i)] = x; });
    if (this.length + add.length > this.max) { this.start += this.length + add.length - this.max; this.length = this.max; } else this.length += add.length;
  }
}
const line = (cols, text = '') => ({ length: cols, text, resize(n) { this.length = n; } });
function terminal(rows) {
  class Buffer {
    constructor() { this._hasScrollback = false; this._rows = rows; this._cols = 80; this.lines = new Ring(rows); this.ybase = this.ydisp = this.y = 0; }
    getNullCell() { return {}; }
    getBlankLine() { return line(this._cols); }
    resize(cols, next) {
      if (next > this.lines.maxLength) this.lines.maxLength = next;
      if (this.lines.length > 0) {
        for (let r = this._rows; r < next; r++) if (this.lines.length < next + this.ybase) this.lines.push(line(cols));
        for (let r = this._rows; r > next; r--) if (this.lines.length > next + this.ybase) { if (this.lines.length > this.ybase + this.y + 1) this.lines.pop(); else { this.ybase++; this.ydisp++; } }
        if (next < this.lines.maxLength) {
          const extra = this.lines.length - next;
          if (extra > 0) { this.lines.trimStart(extra); this.ybase = Math.max(0, this.ybase - extra); this.ydisp = Math.max(0, this.ydisp - extra); }
          this.lines.maxLength = next;
        }
      }
      this._cols = cols; this._rows = next;
    }
  }
  const alt = new Buffer();
  const term = { rows, cols: 80, _core: { buffers: { alt } } };
  return {
    term, alt,
    resize(next) { alt.resize(80, next); term.rows = next; },
    use() { while (alt.lines.length < alt._rows) alt.lines.push(line(80)); }, // tmux enters the alternate screen
    draw() { for (let y = 0; y < term.rows; y++) this.write(y, 'row ' + y); },
    write(y, text) { const l = alt.lines.get(alt.ybase + y); if (l) l.text = text; },
    // One line feed at the bottom of a scroll region that starts at the top (InputHandler.scroll).
    scroll(bottom) {
      const full = alt.lines.length === alt.lines.maxLength;
      alt.lines.splice(alt.ybase + bottom + 1, 0, line(80));
      if (!full) { alt.ybase++; alt.ydisp++; }
    },
    // CSI count S over the rows 0..bottom (InputHandler.scrollUp).
    scrollUp(count, bottom) {
      while (count--) { alt.lines.splice(alt.ybase, 1); alt.lines.splice(alt.ybase + bottom, 0, line(80)); }
    },
    rows: () => Array.from({ length: term.rows }, (_, y) => alt.lines.get(alt.ydisp + y)?.text),
  };
}

// Connect, scroll, a taller window, an agent that clears its screen, then its status line.
function story(t) {
  t.resize(38); // ttyd starts at 41 rows and shrinks when the font size arrives
  t.use();
  t.draw();
  for (let i = 0; i < 5; i++) t.scroll(32);
  t.resize(91);
  t.scrollUp(90, 90);
  t.write(86, 'status');
  return t.rows().filter((x) => x === 'status').length;
}

test('unguarded, the status line is on every row (the defect this file is about)', () => {
  assert.ok(story(terminal(41)) > 80);
});

test('guarded, there is one status line and no history', () => {
  const t = terminal(41);
  guardAltBuffer(t.term);
  assert.equal(story(t), 1);
  assert.equal(altIsSound(t.alt, 91), true);
});

test('a list that is already off is repaired, and the newest rows are kept', () => {
  const t = terminal(41);
  t.resize(38);
  t.use();
  for (let i = 0; i < 3; i++) t.scroll(37);
  t.draw();
  assert.equal(t.alt.ybase, 3);
  const check = guardAltBuffer(t.term);
  assert.equal(t.alt.ybase, 0);
  assert.deepEqual(t.rows(), Array.from({ length: 38 }, (_, y) => 'row ' + y));
  assert.equal(check(), false);
});

test('unknown internals are left alone', () => {
  assert.equal(guardAltBuffer({})(), false);
  assert.equal(guardAltBuffer({ rows: 3, _core: { buffers: { alt: {} } } })(), false);
});
