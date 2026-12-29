#!/usr/bin/env node
// Looks at the editor and merge tools in a browser: project search and replace, the three-way
// conflict view and the image diff. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo -- node scripts/ui-editor-check.mjs [--out PREFIX] [--width 1440,390]
//
// It fills demo/ with files to search, two changed images and a merge that stops on conflicts,
// creates a workspace on it and drives scripts/ui-shot.mjs. Screenshots, per width W:
//   PREFIX-search-W.png            results grouped by file
//   PREFIX-search-replace-W.png    the preview of a replacement, one match and one file left out
//   PREFIX-search-confirm-W.png    the question before anything is written
//   PREFIX-search-done-W.png       after replacing (last width only: it changes the files)
//   PREFIX-image-side-W.png        a changed image, side by side
//   PREFIX-image-slider-W.png      the same with the before/after slider
//   PREFIX-conflict-W.png          base, ours and theirs of a conflicted file
//   PREFIX-conflict-chosen-W.png   with a choice made in every block
//   PREFIX-conflict-saved-W.png    after saving (last width only: it resolves the file)
// It also checks on disk what the replacement and the resolution wrote. Exit status: ui-shot's,
// or 1 when one of those checks fails.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
let status = 0;
const failures = [];
function shot(width, steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501',
    '--eval', select, ...steps], { encoding: 'utf8' });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  status = Math.max(status, run.status ?? 2);
}
const expect = (what, ok) => { if (!ok) failures.push(what); };

const search = (width) => ['--eval', panel('search'), '--click', '.sr-query', '--type', 'session', '--wait', '.sr-match', '--eval', text('.sr-status'), '--shot', `${out}-search`,
  '--click', '.sr-opt[data-key="matchCase"]', '--click', '.sr-opt[data-key="word"]', '--click', '.sr-mode[aria-pressed]', '--wait', '.sr-replace', '--type', 'visit', '--wait', '.sr-new',
  '--click', '.sr-group:first-child .sr-check', '--click', '.sr-group:nth-child(2) .sr-item:nth-child(3) .sr-skip', '--eval', text('.sr-status'), '--shot', `${out}-search-replace`,
  '--click', '.sr-go', '--wait', 'dialog[open]', '--shot', `${out}-search-confirm`,
  ...(width === widths[widths.length - 1] ? ['--click', 'dialog[open] .btn.danger, dialog[open] .btn.primary', '--wait', '.toast', '--sleep', '600', '--eval', text('.sr-status'), '--shot', `${out}-search-done`] : ['--key', 'Escape'])];

for (const width of widths) shot(width, search(width));
// Whole words with the same case; one file and one match were left out.
expect('docs/guide.md was left out of the replacement', read('docs/guide.md').includes('A session starts'));
expect('src/router.js was rewritten except for the match left out', read('src/router.js') === "import { openSession } from './visit.js';\n\nexport function route(request) {\n  const session = openSession(request.user);\n  return { visit, path: request.path };\n}\n");
expect('src/session.js was rewritten', read('src/session.js').includes('const visit = { user, startedAt: Date.now() };'));
expect('the ignored file was not touched', read('dist/bundle.js') === 'var session = "ignored by git";\n');

if (failures.length) {
  console.error('ui-editor-check: ' + failures.join('; '));
  status = Math.max(status, 1);
}
process.exit(status);
