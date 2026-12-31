#!/usr/bin/env node
// Uses a real terminal (ttyd over tmux) the way a finger and a phone's keyboard do, and checks
// what tmux and the program got. Run it in a stack with terminals:
//
//   scripts/ui-stack.sh --ttyd --open --demo --fake-clis -- node scripts/ui-touch-check.mjs [--out PREFIX]
//
// It checks: a drag scrolls tmux by the lines the finger covered; the round button leaves copy
// mode; a long press selects a word, dragging and a handle extend it, Copy copies it, nothing
// of it reaches the program and the keyboard does not open; composed text arrives letter by
// letter and once; a Ctrl held on the bar takes the next letter of the phone's keyboard; the
// arrangement of the key bar. ui-mobile-check.mjs runs it when the stack has terminals.
// Desktop Chromium with touch emulation: not a phone (docs/mobile.md).
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: url, UI_STACK_WORK: work, UI_STACK_FILES: files, UI_STACK_TTYD: ttyd, UI_STACK_TMUX_SOCKET: socket } = process.env;
if (ttyd !== '1') { console.error('ui-touch-check: run it through scripts/ui-stack.sh --ttyd --open --demo --fake-clis -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '/tmp/ghostdev-touch';

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
// An agent with a history longer than a screen, then a line editor of a program: a shell.
const claude = join(work, 'bin', 'claude');
writeFileSync(claude, '#!/bin/bash\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\n' +
  'for i in $(seq 1 400); do echo "row $i src/file-$i.js"; done\nPS1="> " exec bash --norc --noprofile -i\n');
chmodSync(claude, 0o755);
execFileSync('mkdir', ['-p', join(files, 'touch')]);
const { id } = await api('POST', '/workspaces/create', { kind: 'dir', path: 'touch', name: 'touch', agent: 'claude' });
let ws;
for (let i = 0; i < 150 && !ws; i++) { ws = (await api('GET', '/workspaces')).find((w) => w.id === id && w.status === 'ready'); if (!ws) await new Promise((r) => setTimeout(r, 200)); }
const session = ws.sessions[0];
const tmux = (...rest) => execFileSync('tmux', ['-S', socket, ...rest], { encoding: 'utf8' }).trim();

const js = (text) => text.replace(/\s*\n\s*/g, ' ');
// F: the terminal's window; D: what it sent; P: a rectangle's centre in the page.
const START = js(`(async () => {
  (await import('/js/workbench/index.js')).select(${JSON.stringify(ws.id)});
  for (let i = 0; i < 100; i++) {
    const frame = document.querySelector('iframe.content.terminal.on');
    const chat = [...document.querySelectorAll('.cv-input')].some((el) => el.offsetParent);
    if (chat) [...document.querySelectorAll('.cv-faces .seg')].find((b) => b.offsetParent && b.getAttribute('aria-pressed') !== 'true' && !b.classList.contains('on'))?.click();
    else if (frame?.contentWindow.term?.gdBarrier && frame.contentWindow.term.modes.mouseTrackingMode !== 'none') {
      window.F = frame.contentWindow; window.D = []; F.term.onData((d) => D.push(d));
      const store = await import('/js/core/store.js');
      if (store.data.stats?.touchScroll) return 'ready';
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('no terminal with touch bindings');
})()`);
const STATE = js(`(() => {
  const at = document.querySelector('iframe.content.terminal.on').getBoundingClientRect();
  const q = (s) => { const el = F.document.querySelector(s); if (!el || el.hidden) return null; const r = el.getBoundingClientRect(); return [Math.round(at.x + r.x + r.width / 2), Math.round(at.y + r.y + r.height / 2)]; };
  const b = F.term.buffer.active, screen = [];
  for (let i = 0; i < F.term.rows; i++) screen.push(b.getLine(b.viewportY + i).translateToString(true));
  return { screen, cell: F.document.querySelector('.xterm-screen').getBoundingClientRect().height / F.term.rows, top: at.y,
    selected: F.term.getSelection(), bar: q('.gd-sel-bar'), handle: q('.gd-sel-handle[data-end="to"]'), latest: q('.gd-to-bottom'),
    sent: D.splice(0), focused: F.document.hasFocus() && F.document.activeElement === F.term.textarea };
})()`);
const inFrame = (sel) => `F.document.querySelector(${JSON.stringify(sel)}).click(); 'clicked'`;
const key = (id) => ['--click', `#keybar [data-key="${id}"]`];

function drive(name, steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), url, '--touch', '--width', '390x844', '--timeout', '60000', '--eval', START, ...steps, '--shot', `${out}-${name}`], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const report = JSON.parse(run.stdout);
  if (report.failure) throw new Error(`${name}: ${report.failure}`);
  for (const e of [...report.exceptions, ...report.consoleErrors]) check(false, `${name}: ${e.text}`);
  return report.evals.map((e) => e.value).filter((v) => v && typeof v === 'object');
}
let failed = 0;
function check(ok, text) { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); }
const rowAt = (state) => Number(/^row (\d+)/.exec(state.screen.find((l) => l.startsWith('row')))?.[1]);

// Scrolling. The finger rests before it lifts: no glide.
for (const px of [60, 200, 400]) {
  const [before, during] = drive(`scroll-${px}`, ['--eval', STATE, '--swipe', `200,300,200,${300 + px},900,200`, '--sleep', '400', '--eval', STATE]);
  const position = Number(tmux('display-message', '-p', '-t', `=${session}:`, '#{scroll_position}')) || 0;
  const travel = (px - 8) / before.cell;
  check(position === Math.trunc(travel) && rowAt(before) - rowAt(during) === position, `${px} px of drag, ${travel.toFixed(2)} lines of finger travel: tmux scrolled ${position}, the screen moved ${rowAt(before) - rowAt(during)}`);
  tmux('send-keys', '-t', `=${session}:`, '-X', 'cancel');
}
{
  // A synthesized flick is timed by a busy browser: when its last moves arrive late it is a slow
  // drag, with no glide to check. Tried again, up to three times.
  let still, flick, end;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) { try { tmux('send-keys', '-t', `=${session}:`, '-X', 'cancel'); } catch (e) { /* not in copy mode: nothing scrolled */ } }
    [still, flick, end] = drive('back', ['--eval', STATE, '--swipe', '200,300,200,600,120', '--sleep', '1800', '--eval', STATE, '--eval', inFrame('.gd-to-bottom'), '--sleep', '500', '--eval', STATE]);
    if (rowAt(still) - rowAt(flick) > Math.ceil(300 / still.cell)) break;
  }
  check(!!flick.latest && rowAt(still) - rowAt(flick) > Math.ceil(300 / still.cell), `a flick of ${(292 / still.cell).toFixed(1)} lines glides on to ${rowAt(still) - rowAt(flick)}`);
  check(tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_in_mode}') === '0' && !end.latest && end.screen.some((l) => l === '>' || l.startsWith('> ')), 'the round button returns to the prompt and leaves copy mode');
}

// Selecting.
{
  const copied = js(`(async () => { window.C = null; F.navigator.clipboard.writeText = async (text) => { C = text; }; F.document.querySelector('.gd-sel-bar button').click(); await new Promise((r) => setTimeout(r, 100)); return { copied: C }; })()`);
  const blur = `F.term.textarea.blur()`;
  const [word, copy, wider, gone] = drive('select', ['--eval', `${blur}; D.length = 0; 'blurred'`, '--swipe', '90,300,90,300,10,650', '--sleep', '200', '--shot', `${out}-select-word`, '--eval', STATE, '--eval', copied,
    '--swipe', '90,300,200,365,400,100,600', '--sleep', '200', '--eval', STATE, '--shot', `${out}-select-lines`, '--swipe', '300,600,300,600,10,30', '--sleep', '200', '--eval', STATE]);
  check(/^src\/file-\d+\.js$/.test(word.selected) && !!word.bar && !!word.handle, `a long press selects the word under it: ${word.selected}`);
  check(copy.copied === word.selected, `Copy copies it: ${copy.copied}`);
  check(wider.selected.split('\n').length >= 4 && !!wider.bar, `dragging on extends it over ${wider.selected.split('\n').length} lines`);
  check(!gone.selected && !gone.bar, 'a tap elsewhere puts it away');
  check(![word, wider, gone].some((s) => s.focused) && !(word.sent.length + wider.sent.length + gone.sent.length), `nothing was sent to the program and the keyboard stayed closed ${JSON.stringify([word, wider, gone].map((s) => [s.focused, s.sent]))}`);
  const [now] = drive('select-again', ['--swipe', '90,300,90,300,10,650', '--sleep', '200', '--eval', STATE]);
  const [x, y] = now.handle;
  const [moved] = drive('handle', ['--swipe', '90,300,90,300,10,650', '--sleep', '200', '--swipe', `${x},${y},${x},${Math.round(y + 2 * now.cell)},300,50`, '--sleep', '200', '--eval', STATE]);
  check(moved.selected.split('\n').length === 3, `a handle moved two lines down selects ${moved.selected.split('\n').length} lines`);
}

// Typing.
{
  const focus = `F.term.focus(); D.length = 0; 'focused'`;
  const [composed, control, locked] = drive('typing', ['--eval', focus, '--compose', 'e|ec|ehco|echo', '--compose', ' ', '--compose', 'hola', '--eval', STATE,
    ...key('ctrl'), '--shot', `${out}-ctrl-held`, '--compose', 'u', '--compose', 'x|xy', '--sleep', '300', '--eval', STATE,
    ...key('ctrl'), ...key('ctrl'), '--shot', `${out}-ctrl-locked`, '--compose', 'u', '--compose', 'l', ...key('ctrl'), '--compose', 'z', '--eval', STATE, '--key', 'Backspace']);
  const line = composed.sent.join('').split('').reduce((text, ch) => (ch === '\x7f' ? text.slice(0, -1) : text + ch), '');
  check(line === 'echo hola' && composed.sent[0] === 'e', `composed words arrive as composed, letter by letter: ${JSON.stringify(composed.sent)}`);
  check(control.sent.join('') === '\x15xy' && control.screen.some((l) => l === '> xy'), `a held Ctrl takes one letter: ${JSON.stringify(control.sent)}`);
  check(locked.sent.join('') === '\x15\x0cz', `a double tap locks it: ${JSON.stringify(locked.sent)}`);
}
{
  const read = `({ keys: [...document.querySelectorAll('#keybar .key')].map((b) => b.dataset.key), rows: new Set([...document.querySelectorAll('#keybar .key')].map((b) => Math.round(b.getBoundingClientRect().y))).size })`;
  const preset = (name) => js(`import('/js/settings/keys.js').then((m) => { m.openKeyEditor(); document.querySelector('[data-preset="${name}"]').click(); document.querySelector('#key-editor').close(); return 1; })`);
  const [first, vim, tmuxKeys] = drive('keys', ['--eval', read, '--eval', preset('vim'), '--sleep', '100', '--eval', read, '--eval', preset('tmux'), '--sleep', '100', '--eval', read, '--eval', `D.length = 0; 1`, ...key('ctrl-b'), '--sleep', '100']);
  check(first.rows === 2 && vim.rows === 2 && tmuxKeys.rows === 2 && vim.keys.includes('colon') && tmuxKeys.keys[0] === 'ctrl-b', 'the presets change the key bar and fit two rows');
}
console.log(`${failed} failed; screenshots ${out}-NAME-390x844.png`);
process.exit(failed ? 1 : 0);
