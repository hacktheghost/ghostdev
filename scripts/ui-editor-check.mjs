#!/usr/bin/env node
// Looks at the editor and merge tools in a browser: project search and replace, the three-way
// conflict view and the image diff. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo -- node scripts/ui-editor-check.mjs [--out PREFIX] [--width 1440,390]
//
// It fills demo/ with files to search, two changed images and a merge that stops on conflicts,
// creates a workspace on it and drives scripts/ui-shot.mjs. Screenshots, per width W:
//   PREFIX-search-W.png            results grouped by file
//   PREFIX-search-open-W.png       a result opened in the editor at its line
//   PREFIX-search-replace-W.png    the preview of a replacement, one match and one file left out
//   PREFIX-search-confirm-W.png    the question before anything is written
//   PREFIX-search-done-W.png       after replacing (last width only: it changes the files)
//   PREFIX-image-side-W.png        a changed image, side by side
//   PREFIX-image-slider-W.png      the same with the before/after slider
//   PREFIX-image-added-W.png, -deleted-W.png   the one side there is
//   PREFIX-image-large-W.png       a picture over the limit
//   PREFIX-image-svg-W.png, -svg-text-W.png    a drawing as a picture, and as text
//   PREFIX-binary-W.png            a binary file that is no picture
//   PREFIX-conflict-W.png          base, ours and theirs of a conflicted file
//   PREFIX-conflict-chosen-W.png   with a choice made in every block
//   PREFIX-conflict-markers-W.png  the same file with its markers, and the way back
//   PREFIX-conflict-saved-W.png    after saving (last width only: it resolves the file)
// It also checks on disk what the replacement and the resolution wrote. Exit status: ui-shot's,
// or 1 when one of those checks fails.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files } = process.env;
if (!origin || !files) {
  console.error('ui-editor-check: run it through scripts/ui-stack.sh --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-editor');
const widths = option('--width', '1440,390').split(',');
const demo = join(files, 'demo');

// ---- the repository ----
const git = (...argv) => execFileSync('git', argv, { cwd: demo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (path, content) => { mkdirSync(dirname(join(demo, path)), { recursive: true }); writeFileSync(join(demo, path), content); };
const read = (path) => readFileSync(join(demo, path), 'utf8');

// A PNG drawn here: a background, a disc and a bar, so that two versions differ visibly.
function png(width, height, pixel) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buffer) => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const logo = (disc, bar, cx) => png(320, 200, (x, y) => {
  if ((x - cx) ** 2 + (y - 90) ** 2 < 55 ** 2) return disc;
  if (y > 160 && y < 176 && x > 40 && x < 280) return bar;
  return [35, 37, 43];
});

const LINES = ['# Settings', 'name = demo', 'port = 8080', 'theme = dark', 'retries = 3', '', '[cache]', 'size = 64', 'ttl = 300', '', '[log]', 'level = info', 'file = app.log'];
const settings = (changes = {}) => LINES.map((line, i) => changes[i + 1] ?? line).join('\n') + '\n';

git('checkout', '-q', '--', '.');
write('.gitignore', 'dist/\n');
write('src/session.js', 'export function openSession(user) {\n  const session = { user, startedAt: Date.now() };\n  return session;\n}\n\nexport const closeSession = (session) => { session.closed = true; };\n');
write('src/router.js', "import { openSession } from './session.js';\n\nexport function route(request) {\n  const session = openSession(request.user);\n  return { session, path: request.path };\n}\n");
write('docs/guide.md', '# Guide\n\nA session starts when the user signs in.\nEvery Session has an owner.\n');
write('dist/bundle.js', 'var session = "ignored by git";\n');
write('settings.ini', settings());
write('assets/logo.png', logo([252, 237, 177], [111, 215, 157], 110));
// The pictures of the other cases: gone, a drawing, one that is no picture, one over the limit of
// the server (5 MB), and a file that is binary and no picture at all.
const drawing = (fill, size = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"${size}>\n  <script>document.title = 'ran'; parent.document.title = 'ran';</script>\n  <circle cx="60" cy="40" r="30" fill="${fill}" onload="parent.document.title = 'ran'"/>\n</svg>\n`;
const noise = (seed) => { let x = seed; return png(1500, 1300, () => [0, 0, 0].map(() => (x = Math.imul(x, 1103515245) + 12345 | 0) >>> 16 & 255)); };
write('assets/old.png', logo([111, 215, 157], [252, 237, 177], 160));
write('assets/mark.svg', drawing('#6fd79d', ' width="120" height="80"'));
write('assets/broken.png', Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
write('assets/huge.png', noise(1));
write('data.bin', Buffer.from([0, 1, 2, 3]));
git('add', '-A');
git('commit', '-q', '-m', 'Files to search');
git('checkout', '-q', '-b', 'feature');
write('settings.ini', settings({ 3: 'port = 9090', 9: 'ttl = 600', 12: 'level = debug' }));
git('commit', '-q', '-am', 'Feature settings');
git('checkout', '-q', 'main');
write('settings.ini', settings({ 3: 'port = 3000', 5: 'retries = 5', 12: 'level = warn' }));
git('commit', '-q', '-am', 'Main settings');
write('assets/logo.png', logo([255, 122, 132], [245, 181, 68], 210));
try { git('merge', 'feature'); } catch (e) { /* stops on the conflicts, as wanted */ }
rmSync(join(demo, 'assets/old.png'));
write('assets/new.png', png(64, 300, (x, y) => (y % 20 < 10 ? [252, 237, 177] : [111, 215, 157])));
write('assets/mark.svg', drawing('#ff7a84'));
write('assets/broken.png', Buffer.from([137, 80, 78, 71, 0, 9, 9, 9, 9]));
write('assets/huge.png', noise(2));
write('data.bin', Buffer.from([0, 1, 2, 3, 4, 5]));

// ---- the workspace ----
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));

// ---- the browser ----
const select = `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(ws.id)}); return m.currentWorkspace()?.name; })`;
const panel = (id) => `import('/js/panels/host.js').then((m) => { m.open(${JSON.stringify(id)}); return m.activeId(); })`;
const text = (sel) => `document.querySelector(${JSON.stringify(sel)})?.textContent`;
// Resolves once an element matching `sel` holds exactly `value`.
const shows = (sel, value) => `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  if ([...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent === ${JSON.stringify(value)})) done(true);
  else if (Date.now() > end) fail(new Error('never showed ' + ${JSON.stringify(value)})); else setTimeout(look, 100); })(); })`;
// Polls `test` (an expression) in the page until it is truthy.
const eventually = (test, what) => `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  let value; try { value = ${test}; } catch (e) { value = null; }
  if (value) done(value === true ? true : String(value)); else if (Date.now() > end) fail(new Error(${JSON.stringify('never: ' + what)})); else setTimeout(look, 100); })(); })`;
// Opens a file of the changes panel: back to the list where the diff covers it, then its row.
const openChange = (name) => eventually(`(() => {
  const row = [...document.querySelectorAll('.ch-row.ch-file')].find((r) => r.checkVisibility() && r.textContent.includes(${JSON.stringify(name)}));
  if (row) { row.click(); return true; }
  const back = document.querySelector('.df-back');
  if (back && back.checkVisibility()) back.click();
  return false; })()`, 'a row for ' + name);
const loaded = (sel) => eventually(`[...document.querySelectorAll(${JSON.stringify(sel)})].length > 0 && [...document.querySelectorAll(${JSON.stringify(sel)})].every((img) => img.complete && img.naturalWidth > 0)`, sel + ' loaded');
const slideTo = (value) => `(() => { const range = document.querySelector('.df-slide-range'); range.value = ${value}; range.dispatchEvent(new Event('input', { bubbles: true })); return getComputedStyle(document.querySelector('.df-slide-before')).clipPath; })()`;
// Clicks the result of `name` at `line`, by what the row says and not by where it is.
const openResult = (name, line) => eventually(`(() => {
  const group = [...document.querySelectorAll('.sr-group')].find((g) => g.querySelector('.sr-name')?.textContent === ${JSON.stringify(name)});
  const row = group && [...group.querySelectorAll('.sr-match')].find((m) => m.querySelector('.sr-line').textContent === '${line}');
  if (!row) return false;
  row.click();
  return true; })()`, `a result in ${name} at line ${line}`);
const editorLine = `(() => { const area = document.querySelector('textarea.editor-text[aria-label="router.js"]');
  return area && area.selectionStart > 0 && 'router.js open at line ' + area.value.slice(0, area.selectionStart).split('\\n').length; })()`;
let status = 0;
const failures = [];
function shot(width, steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'status of 413', '--allow', 'huge.png',
    '--eval', select, ...steps], { encoding: 'utf8' });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  status = Math.max(status, run.status ?? 2);
}
const expect = (what, ok) => { if (!ok) failures.push(what); };

const search = (width) => ['--eval', panel('search'), '--click', '.sr-query', '--type', 'session', '--wait', '.sr-match', '--eval', text('.sr-status'), '--shot', `${out}-search`,
  // A result opens the file in the editor with the cursor on its line (router.js, line 4).
  '--eval', openResult('router.js', 4), '--eval', eventually(editorLine, 'the editor on router.js'), '--shot', `${out}-search-open`,
  '--eval', panel('search'), '--wait', '.sr-match',
  '--click', '.sr-opt[data-key="matchCase"]', '--click', '.sr-opt[data-key="word"]', '--click', '.sr-mode[aria-pressed]', '--wait', '.sr-replace', '--type', 'visit', '--eval', shows('.sr-new', 'visit'),
  '--click', '.sr-group:first-child .sr-check', '--click', '.sr-group:nth-child(2) .sr-item:nth-child(3) .sr-skip', '--eval', text('.sr-status'), '--shot', `${out}-search-replace`,
  '--click', '.sr-go', '--wait', 'dialog[open]', '--shot', `${out}-search-confirm`,
  ...(width === widths[widths.length - 1] ? ['--click', 'dialog[open] .btn.danger, dialog[open] .btn.primary', '--wait', '.toast', '--sleep', '600', '--eval', text('.sr-status'), '--shot', `${out}-search-done`,
  '--eval', eventually(`(() => { const area = document.querySelector('textarea.editor-text[aria-label="router.js"]'); return area && area.value.includes("return { visit, path") && 'the open editor shows the replacement'; })()`, 'the open editor to reload'), '--eval', `document.querySelectorAll('.toast button').forEach((b) => b.click())`] : ['--key', 'Escape'])];

const image = () => ['--eval', panel('changes'), '--eval', openChange('logo.png'), '--click', '.df-image-mode [data-mode="side"]', '--eval', loaded('.df-images img'), '--shot', `${out}-image-side`,
  '--click', '.df-image-mode [data-mode="slider"]', '--eval', loaded('.df-slide-stage img'), '--eval', slideTo(35), '--shot', `${out}-image-slider`];

// What stands under the pictures on screen, as "Before · 320 × 200 · 1.2 KB | After · …".
const captions = (test, what) => eventually(`(() => { const said = [...document.querySelectorAll('.df-images figcaption')].map((f) => f.textContent).join(' | '); return (${test})(said, document.querySelectorAll('.df-images img').length) && said; })()`, what);
const fits = eventually(`(() => { const s = document.querySelector('.df-scroll'); return s.scrollWidth <= s.clientWidth && 'nothing is wider than the panel'; })()`, 'pictures inside the panel');
const kinds = () => [
  '--eval', openChange('logo.png'), '--click', '.df-image-mode [data-mode="side"]', '--eval', captions(`(said, n) => n === 2 && said.split('320 × 200').length === 3 && /B$/.test(said)`, 'both sides with their dimensions and sizes'), '--eval', fits,
  '--eval', openChange('new.png'), '--eval', captions(`(said, n) => n === 1 && /^After · 64 × 300 · /.test(said)`, 'the added picture alone'), '--eval', eventually(`!document.querySelector('.df-image-mode') && 'no comparison to choose'`, 'no comparison'), '--eval', fits, '--shot', `${out}-image-added`,
  '--eval', openChange('old.png'), '--eval', captions(`(said, n) => n === 1 && /^Before · 320 × 200 · /.test(said)`, 'the deleted picture alone'), '--shot', `${out}-image-deleted`,
  '--eval', openChange('broken.png'), '--eval', captions(`(said, n) => n === 0 && said.split('cannot be shown').length === 3`, 'a damaged picture to say so'),
  '--eval', openChange('huge.png'), '--eval', captions(`(said, n) => n === 0 && said.split('too large to show here').length === 3`, 'a picture over the limit to say so'), '--shot', `${out}-image-large`,
  '--eval', openChange('data.bin'), '--eval', eventually(`document.querySelector('.df-state p')?.textContent === 'Binary file.' && document.querySelector('.df-sizes').textContent === '4 B → 6 B' && !document.querySelector('.df-images') && 'binary, 4 B → 6 B'`, 'the binary file to say so'), '--shot', `${out}-binary`,
  // A drawing: as a picture first, its text a button away. Its script never runs and it is never part of the page.
  '--eval', openChange('mark.svg'), '--eval', captions(`(said, n) => n === 2 && /^Before · 120 × 80 · /.test(said) && /After · [\\d.]+ B$/.test(said)`, 'the drawing on both sides'), '--shot', `${out}-image-svg`,
  '--eval', eventually(`!document.querySelector('.df-scroll svg, .df-scroll object, .df-scroll embed, .df-scroll iframe') && document.title !== 'ran' && 'only as <img>'`, 'the drawing to stay an image'),
  '--click', '.df-picturebtn', '--eval', eventually(`!document.querySelector('.df-images') && document.querySelector('.df-scroll').textContent.includes('#ff7a84') && 'its text'`, 'the text of the drawing'), '--eval', fits, '--shot', `${out}-image-svg-text`,
  '--click', '.df-picturebtn', '--eval', loaded('.df-images img')];

const pick = (n, side) => ['--click', `.mg-block:nth-of-type(${n}) .mg-pick[data-pick="${side}"]`];
const conflict = (width) => ['--eval', openChange('settings.ini'), '--wait', '.mg-block', '--eval', text('.mg-progress'), '--shot', `${out}-conflict`,
  ...pick(1, 'theirs'), ...pick(2, 'both'), '--eval', text('.mg-progress'), '--shot', `${out}-conflict-chosen`,
  '--click', '.mg-markers', '--wait', '.df-banner-actions', '--shot', `${out}-conflict-markers`, '--click', '.df-banner-actions .btn:first-child', '--wait', '.mg-block',
  '--eval', text('.mg-progress'),
  ...(width === widths[widths.length - 1] ? ['--click', '.mg-save', '--eval', eventually(`!document.querySelector('.mg')`, 'the conflict view to close'), '--sleep', '600', '--shot', `${out}-conflict-saved`] : [])];

for (const width of widths) shot(width, [...search(width), ...image(), ...kinds(), ...conflict(width)]);
// Whole words with the same case; one file and one match were left out.
expect('docs/guide.md was left out of the replacement', read('docs/guide.md').includes('A session starts'));
expect('src/router.js was rewritten except for the match left out', read('src/router.js') === "import { openSession } from './visit.js';\n\nexport function route(request) {\n  const session = openSession(request.user);\n  return { visit, path: request.path };\n}\n");
expect('src/session.js was rewritten', read('src/session.js').includes('const visit = { user, startedAt: Date.now() };'));
expect('the ignored file was not touched', read('dist/bundle.js') === 'var session = "ignored by git";\n');

// Theirs for the port, both for the log level; what merged cleanly comes from both branches.
expect('settings.ini holds the chosen resolution', read('settings.ini') === settings({ 3: 'port = 9090', 5: 'retries = 5', 9: 'ttl = 600', 12: 'level = warn\nlevel = debug' }));
expect('settings.ini is no longer in conflict', git('diff', '--name-only', '--diff-filter=U').trim() === '');
expect('settings.ini is staged', git('diff', '--cached', '--name-only').split('\n').includes('settings.ini'));

if (failures.length) {
  console.error('ui-editor-check: ' + failures.join('; '));
  status = Math.max(status, 1);
}
process.exit(status);
