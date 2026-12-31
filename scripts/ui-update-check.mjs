#!/usr/bin/env node
// Looks at the updates of the desktop application as a person does, against an update server
// this starts itself (server/test/helpers/update-site.js). Nothing real is asked or installed:
// the application's side, window.ghostdevShell, is a stand-in that notes what it is told.
//
//   scripts/ui-stack.sh --updates windows-x64 --open --demo -- node scripts/ui-update-check.mjs [--out PREFIX] [--width 1440,390]
//   scripts/ui-stack.sh --updates linux-x64-deb --open -- node scripts/ui-update-check.mjs --by-hand
//   scripts/ui-stack.sh --updates none --open -- node scripts/ui-update-check.mjs --none
//
// Per width: what is new after an update (first width), available, downloading, cancelled,
// ready, the question while sessions run, an installation that fails, a package with a wrong
// signature, a version that is skipped and shown again, channels, off, and Spanish.
// Pictures: PREFIX-<step>-W.png. Exit status: 0, or 1.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import site from '../server/test/helpers/update-site.js';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_UPDATE_PORT: port, UI_STACK_UPDATE_KEY: keyFile } = process.env;
if (!port) { console.error('ui-update-check: run it through scripts/ui-stack.sh --updates PACKAGE --open -- ...'); process.exit(2); }
const out = option('--out', '/tmp/ghostdev-update');
const key = site.makeKey(readFileSync(keyFile, 'utf8'));
const server = await site.updateSite({ port: Number(port) });

const failures = [];
const expect = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); if (!ok) failures.push(what); };
const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn) => {
  for (const end = Date.now() + 30000; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) { const value = await fn(); if (value) return value; }
  throw new Error(`timed out waiting for ${what}`);
};
const status = (wanted) => until(wanted, async () => { const s = await api('GET', '/desktop/update'); return s.update?.status === wanted && s; });

// The page as the application's window has it. The app itself began without the bridge, as in a
// browser: its part for the application is started once more.
const SHELL = `(async () => { while (!document.querySelector('#set-updates-group')) await new Promise((r) => setTimeout(r, 50));
  document.querySelector('#set-updates-group').remove(); window.opened = []; window.installed = [];
  window.ghostdevShell = { openExternal: (u) => window.opened.push(u), download() {}, reveal() {}, installUpdate: (v) => { window.installed.push(v); return new Promise((ok, no) => setTimeout(() => no('desktopUpdate.signature'), 2500)); } };
  await (await import('/js/app/update.js')).initUpdate(); return 'shell'; })()`;
const LOOK = `JSON.stringify((() => { const $ = (id) => document.getElementById(id); const seen = (id) => !!$(id)?.checkVisibility(); const said = (id) => (seen(id) ? $(id).textContent.trim() : null);
  const pop = $('update-pop'), box = pop.getBoundingClientRect(), root = $('settings-dialog').open ? $('set-updates-group') : pop;
  const coarse = matchMedia('(pointer: coarse)').matches;
  return { chip: seen('update-chip') ? $('update-chip').getAttribute('aria-label') : null, chipWords: said('update-chip-text'), open: pop.matches(':popover-open'), title: said('update-title'), versions: said('update-versions'), notes: said('update-notes'), why: said('update-why'), detail: said('update-detail'), got: said('update-got'),
    buttons: [...pop.querySelectorAll('button')].filter((b) => b.checkVisibility()).map((b) => b.textContent), onQuit: seen('update-quit-row'),
    question: document.querySelector('dialog.small[open]')?.innerText || null, toasts: [...document.querySelectorAll('.toast-text')].map((e) => e.textContent), installed: window.installed, opened: window.opened,
    about: { how: said('set-updates-how'), fixed: said('set-updates-fixed'), said: said('set-updates-said'), auto: seen('set-updates-auto'), quit: seen('set-updates-quit'), channel: seen('set-updates-channel') ? $('set-updates-channel').value : null, on: $('set-updates')?.checked, locked: $('set-updates')?.disabled },
    inside: !pop.matches(':popover-open') || (box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight + 1), page: document.documentElement.scrollWidth <= innerWidth, wide: root ? root.scrollWidth - root.clientWidth : 0,
    small: coarse && root ? [...root.querySelectorAll('button')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 40).map((b) => b.id) : [] }; })())`;
const pageUntil = (test) => ['--eval', `new Promise((done, no) => { const end = Date.now() + 15000; (function look() { if (${test}) done('there'); else if (Date.now() > end) no(new Error('never: ' + ${JSON.stringify(test)})); else setTimeout(look, 50); })(); })`];
const titled = (words) => pageUntil(`document.getElementById('update-title').textContent === ${JSON.stringify(words)}`);
const settings = ['--eval', `import('/js/settings/surface.js').then((m) => { m.openSettings('about'); return 'settings'; })`, '--wait', '#set-updates-version', '--sleep', '250'];
const spanish = ['--eval', `import('/js/i18n/index.js').then((m) => { m.setLang('es'); return 'es'; })`];
const chip = ['--click', '#update-chip', '--wait', '#update-pop:popover-open', '--sleep', '150'];

// One page: the steps, and what `look` saw each time it was asked for. ['look', NAME] takes a picture.
async function visit(width, steps) {
  const list = ['--eval', SHELL, '--sleep', '200', ...steps.flatMap((s) => (Array.isArray(s) && s[0] === 'look' ? ['--shot', `${out}-${s[1]}`, '--eval', LOOK] : s))];
  const child = spawn(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', String(width), '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'status of 501', ...list], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '', wrong = '';
  child.stdout.on('data', (d) => { text += d; }); child.stderr.on('data', (d) => { wrong += d; });
  const code = await new Promise((r) => child.on('close', r));
  if (code) { console.log(text); console.log(wrong); }
  const names = steps.filter((s) => Array.isArray(s) && s[0] === 'look').map((s) => s[1]);
  expect(`${width}: ${names.join(', ')}: no errors in the browser`, code === 0);
  let evals = [];
  try { evals = JSON.parse(text).evals.map((e) => (e && typeof e === 'object' && 'value' in e ? e.value : e)); } catch (e) { /* said above */ }
  const seen = evals.filter((e) => typeof e === 'string' && e.startsWith('{')).map((e) => JSON.parse(e));
  const views = Object.fromEntries(names.map((name, i) => [name, seen[i] || { about: {}, buttons: [], toasts: [] }]));
  for (const [name, v] of Object.entries(views)) expect(`${width}: ${name}: inside the screen, nothing cut, buttons a finger can hit`, v.inside && v.page && v.wide <= 1 && !v.small?.length, { inside: v.inside, page: v.page, wide: v.wide, small: v.small });
  return views;
}
const look = (name) => ['look', name];
const offer = (version, more = {}) => site.manifest(key, version, server.content, { ghostdev: { notes: { en: `What is new in ${version}.`, es: `Novedades de la ${version}.` }, page: null, ...more } });
const steps = (...groups) => groups.flatMap((g) => (g[0] === 'look' ? [g] : g));

await api('POST', '/setup', { done: true }).catch(() => {});
let next = 1;
const widths = option('--width', '1440,390').split(',').map(Number);

async function byItself() {
  await api('POST', '/desktop/update', { download: false });
  for (const width of widths) {
    if (width === widths[0]) {
      const { news } = await visit(width, steps(pageUntil(`document.getElementById('update-pop').matches(':popover-open')`), look('news')));
      expect(`${width}: after an update it says what is new, by itself`, news.title === 'ghostdev is updated' && /0\.0\.9 to 0\.1\.0/.test(news.versions) && /inside the application/.test(news.notes) && news.buttons.join() === 'Close', news);
      const again = await visit(width, steps(['--wait', '#update-pop:popover-open'], ['--click', '#update-later'], ['--sleep', '400'], look('news-read')));
      expect(`${width}: and once read, no more`, again['news-read'].chip === null, again['news-read']);
    }
    server.slow = 0;
    const v1 = `0.${++next}.0`;
    server.channels = { stable: offer(v1), preview: offer(v1) };
    await api('POST', '/desktop/update', { channel: 'stable', enabled: true, download: false });
    await api('POST', '/desktop/update/check', {});
    server.slow = 120;
    let v = await visit(width, steps(chip, look('available'), ['--click', '#update-act'], titled('Downloading the update'), ['--sleep', '900'], look('downloading'), ['--click', '#update-skip'], pageUntil(`!document.getElementById('update-chip').checkVisibility()`), settings, look('about-skipped')));
    expect(`${width}: available: both versions, what is new, and the ways to answer`, v.available.title === 'Update available' && v.available.versions === `ghostdev ${v1} (you have 0.1.0)` && v.available.notes === `What is new in ${v1}.` && v.available.buttons.join() === 'Download the update,Later,Skip this version', v.available);
    expect(`${width}: ${width < 900 ? 'the chip is a mark with a name' : 'the chip says it in words'}`, v.available.chip === `Update available: ${v1}` && (v.available.chipWords !== null) === width >= 900, v.available);
    expect(`${width}: downloading: how far it is, and a way to stop`, / of /.test(v.downloading.got) && v.downloading.buttons.join() === 'Close,Cancel the download', v.downloading);
    expect(`${width}: cancelled: no chip, and About remembers`, v['about-skipped'].chip === null && v['about-skipped'].about.said === `You skipped version ${v1}.`, v['about-skipped']);
    expect(`${width}: About says how this copy is updated`, /updates itself/.test(v['about-skipped'].about.how) && v['about-skipped'].about.auto && v['about-skipped'].about.channel === 'stable', v['about-skipped'].about);

    server.slow = 0;
    v = await visit(width, steps(settings, ['--click', '#set-updates-show'], titled('Update ready'), ['--wait', '#update-pop:popover-open'], ['--sleep', '200'], look('ready'), spanish, ['--sleep', '200'], look('ready-es')));
    expect(`${width}: shown again from About, it is fetched and ready`, v.ready.buttons.join() === 'Update and restart,Later,Skip this version' && v.ready.onQuit, v.ready);
    expect(`${width}: said once in a corner`, v.ready.toasts.some((s) => s === `ghostdev ${v1} is ready to install.`), v.ready.toasts);
    expect(`${width}: in Spanish`, v['ready-es'].title === 'Actualización lista' && v['ready-es'].notes === `Novedades de la ${v1}.` && v['ready-es'].buttons[0] === 'Actualizar y reiniciar', v['ready-es']);

    // Without sessions it goes on at once; with them it says what happens to them.
    const running = (await api('GET', '/sessions')).length;
    if (!running) {
      v = await visit(width, steps(chip, ['--click', '#update-act'], pageUntil("window.installed.length"), ["--sleep", "200"], look('starting')));
      expect(`${width}: nothing runs: no question`, v.starting.installed.join() === v1 && v.starting.why === 'Checking the package…', v.starting);
      const made = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'shell' });
      await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === made.id && w.status === 'ready'));
    }
    v = await visit(width, steps(['--sleep', '800'], chip, ['--click', '#update-act'], ['--wait', 'dialog.small[open]'], ['--sleep', '200'], look('question'), ['--click', 'dialog.small .btn.primary'], pageUntil(`document.querySelector('.toast.is-error')`), ['--sleep', '200'], look('refused')));
    expect(`${width}: a session runs: it says that it goes on`, new RegExp(`Update to ghostdev ${v1.replaceAll('.', '\\.')}\\?`).test(v.question.question) && /keeps running/.test(v.question.question) && !v.question.installed.length, v.question);
    expect(`${width}: the application refuses the package: why, and nothing is lost`, v.refused.installed.join() === v1 && v.refused.toasts.some((s) => /signature/.test(s)), v.refused);

    // A version that cannot take the sessions over.
    const v2 = `0.${++next}.0`;
    server.channels.stable = offer(v2, { hostProtocol: 99 });
    await api('POST', '/desktop/update', { download: true });
    await api('POST', '/desktop/update/check', {});
    await status('ready');
    v = await visit(width, steps(['--sleep', '800'], chip, ['--click', '#update-act'], ['--wait', 'dialog.small[open]'], ['--sleep', '200'], look('question-end'), ['--key', 'Escape'], ['--sleep', '300'], ['--eval', `'left'`]));
    expect(`${width}: sessions that would end are said to end`, /open sessions end/.test(v['question-end'].question), v['question-end']);

    // A package that is not what the publisher signed.
    const v3 = `0.${++next}.0`;
    server.channels.stable = offer(v3);
    const good = server.content;
    server.content = Buffer.alloc(good.length, 1);
    await api('POST', '/desktop/update/check', {});
    await status('failed');
    v = await visit(width, steps(chip, look('failed'), settings, look('about-failed')));
    expect(`${width}: a wrong package: what happened, try again, and no link to that server`, v.failed.title === 'Update failed' && /signature/.test(v.failed.why) && v.failed.buttons.includes('Try again') && !v.failed.buttons.includes('Get the full installer'), v.failed);
    server.content = good;

    // The connection breaks: the installer is a way out.
    const v4 = `0.${++next}.0`;
    server.channels.stable = offer(v4);
    server.answer = (req, res) => { if (!req.url.startsWith('/releases/')) return false; res.writeHead(503).end(); return true; };
    await api('POST', '/desktop/update/check', {});
    await status('failed');
    v = await visit(width, steps(chip, look('failed-network'), ['--click', '#update-link'], ['--sleep', '200'], ['--eval', LOOK]));
    expect(`${width}: a server that does not answer: the full installer`, /did not answer/.test(v['failed-network'].why) && v['failed-network'].buttons.includes('Get the full installer'), v['failed-network']);
    server.answer = null;

    // Channels: the other one has something newer. Then off.
    const v5 = `0.${++next}.0-preview.1`;
    server.channels.preview = offer(v5);
    v = await visit(width, steps(settings, ['--eval', `(() => { const s = document.getElementById('set-updates-channel'); s.value = 'preview'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'preview'; })()`],
      pageUntil(`document.getElementById('set-updates-said').textContent.includes(${JSON.stringify(`${v5} is ready`)})`), ['--eval', `document.getElementById('set-updates-group').scrollIntoView(), 'top'`], look('about-preview'), spanish, ['--sleep', '200'], look('about-es'),
      ['--click', '#set-updates'], pageUntil(`!document.getElementById('set-updates-row').checkVisibility()`), look('about-off')));
    expect(`${width}: the channel of previews offers its version`, v['about-preview'].about.channel === 'preview' && v['about-preview'].chip === `Update ready: ${v5}`, v['about-preview']);
    expect(`${width}: About in Spanish`, /se actualiza sola/.test(v['about-es'].about.how) && /lista para instalarse/.test(v['about-es'].about.said), v['about-es'].about);
    expect(`${width}: off: no chip and nothing asked`, v['about-off'].chip === null && !v['about-off'].about.on && !v['about-off'].about.auto, v['about-off']);
  }
}

async function byHand() {
  server.channels = { stable: offer('0.2.0'), preview: offer('0.2.0') };
  await api('POST', '/desktop/update', { news: false });
  await api('POST', '/desktop/update/check', {});
  for (const width of widths) {
    const v = await visit(width, steps(chip, look('package'), ['--click', '#update-link'], ['--sleep', '200'], settings, look('about-package')));
    expect(`${width}: a package: it says how, and opens the file`, /package manager/.test(v.package.why) && v.package.buttons[0] === 'Get the full installer' && !v.package.buttons.includes('Download the update'), v.package);
    expect(`${width}: the link is the package of this copy`, v['about-package'].opened[0] === `${server.url}/releases/0.2.0/ghostdev.deb`, v['about-package'].opened);
    expect(`${width}: About gives the command, and no choices that do nothing`, /sudo apt install/.test(v['about-package'].about.how) && !v['about-package'].about.auto && !v['about-package'].about.quit, v['about-package'].about);
  }
}

async function notConfigured() {
  await api('POST', '/desktop/update', { news: false });
  for (const width of widths) {
    const v = await visit(width, steps(settings, look('about-none'), spanish, ['--sleep', '200'], look('about-none-es')));
    expect(`${width}: no update server yet: it says so, and what to do meanwhile`, v['about-none'].chip === null && /no update server yet/.test(v['about-none'].about.fixed) && v['about-none'].about.locked && !v['about-none'].about.on && v['about-none'].about.said === null && v['about-none'].about.how === null, v['about-none'].about);
  }
  expect('and nothing was asked of anybody', server.asked.length === 0, server.asked);
}

try { await (args.includes('--by-hand') ? byHand() : args.includes('--none') ? notConfigured() : byItself()); } catch (e) { expect('the whole walk', false, e.stack); }
server.close();
if (failures.length) console.error(`${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
