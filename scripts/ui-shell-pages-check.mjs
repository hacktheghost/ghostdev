#!/usr/bin/env node
// Looks at the pages the desktop shell shows by itself (desktop/shell/ui: the start, a start
// that failed, the Quit question) in Chromium, with a stand-in for the shell's commands and the
// Content-Security-Policy of tauri.conf.json. Needs no stack:
//
//   node scripts/ui-shell-pages-check.mjs [--out PREFIX] [--width 1440,390]
//
// It checks that the steps follow the shell, that each cause has its own words in the four
// languages, that "Try again", "Copy details" and "Open log folder" call the shell and say how
// it went, and that nothing is wider than the window. What it cannot say: how WebView2 or
// WebKitGTK draw them, and that the real shell answers (desktop/README.md).
// Screenshots: PREFIX-PAGE-LANG-WIDTH.png. Exit status 0 when everything held.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const shell = join(here, '..', 'desktop', 'shell');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-shell');
const widths = option('--width', '1440,390');
const csp = JSON.parse(readFileSync(join(shell, 'src-tauri/tauri.conf.json'), 'utf8')).app.security.csp;

// The shell's side: ?lang, ?error, ?cause and ?sessions make the page's boot value.
const STAND_IN = `
const q = new URLSearchParams(location.search);
Object.defineProperty(navigator, 'language', { value: q.get('lang') || 'en' });
window.__GHOSTDEV_SHELL__ = q.has('error') ? { error: q.get('error'), cause: q.get('cause'), logs: 'C:\\\\Users\\\\ana\\\\.ghostdev\\\\logs' } : q.has('sessions') ? { sessions: q.get('sessions') } : {};
window.calls = [];
window.step = q.get('step') || '';
const answers = { startup_step: () => window.step, startup_details: () => 'ghostdev 0.1.0\\nwindows x86_64', startup_logs: () => { if (q.has('nologs')) throw 'no'; }, startup_retry: () => { throw 'still closing'; } };
window.__TAURI__ = { core: { invoke: async (name) => { if (name !== 'startup_step') window.calls.push(name); return answers[name] ? answers[name]() : undefined; } } };
`;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (path === '/stand-in.js') { res.writeHead(200, { 'Content-Type': TYPES['.js'] }); return res.end(STAND_IN); }
  if (!/^\/(index|quit)\.html$|^\/ui\.(css|js)$/.test(path)) { res.writeHead(404); return res.end(); }
  let body = readFileSync(join(shell, 'ui', path.slice(1)), 'utf8');
  if (path.endsWith('.html')) body = body.replace('<script type="module"', '<script src="stand-in.js"></script>\n<script type="module"');
  res.writeHead(200, { 'Content-Type': TYPES[extname(path)], 'Content-Security-Policy': csp });
  res.end(body);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

let failed = 0;
const FITS = `if (document.documentElement.scrollWidth > innerWidth) throw new Error('wider than the window: ' + document.documentElement.scrollWidth)`;
const untranslated = `if ([...document.querySelectorAll('[data-t]')].some((e) => !e.textContent || e.textContent === e.dataset.t)) throw new Error('a text is missing')`;
async function look(name, path, steps) {
  const child = spawn(process.execPath, [join(here, 'ui-shot.mjs'), `${origin}${path}`, '--width', widths, '--out', `${out}-${name}`, ...steps, '--eval', FITS, '--eval', untranslated,
    ...(args.includes('--no-sandbox') ? ['--no-sandbox'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; }); child.stderr.on('data', (d) => { text += d; });
  const code = await new Promise((done) => child.on('close', done));
  console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${name}`);
  if (code !== 0) { failed++; console.log(text); }
}
const js = (code) => ['--eval', code];
const expect = (what, code) => js(`(async () => { for (let i = 0; i < 40; i++) { if (${code}) return true; await new Promise((r) => setTimeout(r, 50)); } throw new Error(${JSON.stringify(what)}); })()`);

for (const lang of ['en', 'es', 'pt', 'fr']) {
  await look(`install-${lang}`, `/index.html?lang=${lang}&step=install`, ['--wait', '#splash',
    ...expect('the page does not say that it installs', `!document.getElementById('installing').hidden && document.getElementById('steps').hidden && document.getElementById('said').textContent`), ...js(`new Promise((r) => setTimeout(r, 1500))`)]);
}
for (const lang of ['en', 'es', 'pt', 'fr']) {
  await look(`start-${lang}`, `/index.html?lang=${lang}&step=host`, ['--wait', '#splash',
    ...expect('the first step is not the current one', `document.querySelector('[data-step=host]').className === 'now'`),
    ...js(`window.step = 'server'`),
    ...expect('the steps do not follow the shell', `document.querySelector('[data-step=host]').className === 'done' && document.querySelector('[data-step=server]').className === 'now' && document.getElementById('said').textContent`),
    ...js(`document.getElementById('longer').hidden = false`), '--sleep', '1400']);
  await look(`failed-${lang}`, `/index.html?lang=${lang}&cause=host&error=${encodeURIComponent('session host: exited before it was ready (exit code: 1)\n[host] cannot create the pipe: Access is denied. (os error 5)')}`, ['--wait', '#failure',
    // A gradient in a hidden picture draws nothing: each picture has its own
    ...expect('two pictures share an id', `new Set([...document.querySelectorAll('[id]')].map((e) => e.id)).size === document.querySelectorAll('[id]').length`),
    ...expect('"Try again" does not have the focus', `document.activeElement.id === 'retry'`),
    '--click', '#retry', ...expect('a refused retry is not said', `window.calls.includes('startup_retry') && document.getElementById('answer').textContent && !document.getElementById('retry').disabled`),
    '--click', '#logs', ...expect('the folder is not asked for', `window.calls.includes('startup_logs')`),
    '--click', '#copy', ...expect('copying says nothing', `window.calls.includes('startup_details') && document.getElementById('answer').textContent`)]);
  await look(`quit-${lang}`, `/quit.html?lang=${lang}&sessions=3`, ['--wait', '#keep',
    ...expect('the number is not there', `document.getElementById('status').textContent.includes('3')`),
    '--click', '#stop', ...expect('the button calls nothing', `window.calls.includes('quit_stop')`)]);
}
const source = readFileSync(join(shell, 'ui/ui.js'), 'utf8');
const causes = [...readFileSync(join(shell, 'supervisor/src/report.rs'), 'utf8').split('#[cfg(test)]')[0].matchAll(/=> "([a-z]+)"/g)].map((m) => m[1]);
for (const cause of [...causes.filter((c) => c !== 'running'), 'stopped']) { // "running": the second copy just leaves
  for (const key of ['cause', 'remedy']) {
    const name = key + cause[0].toUpperCase() + cause.slice(1);
    if (source.split(`\n    ${name}: `).length !== 5) { failed++; console.log(`FAIL ${name} is not in the four languages`); }
  }
}
server.close();
process.exit(failed ? 1 : 0);
