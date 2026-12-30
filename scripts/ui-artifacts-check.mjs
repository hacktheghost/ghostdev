#!/usr/bin/env node
// Artifacts as a person meets them: an agent publishes, the panel shows it, the user comments and
// shares. Run it in a throwaway stack:
//
//   scripts/ui-stack.sh --open --demo --ttyd --fake-agent --fake-clis -- node scripts/ui-artifacts-check.mjs [--out PREFIX] [--width 1440,390]
//
// The agent's side is the real `ghostdev artifact` command with the token of a session. At each
// width: the notice leads to the panel; a Markdown document, a folder of HTML with its own script,
// style and module, a picture; two versions and going back to the first; a comment, which the
// command then prints; a share link made, opened by a browser that knows nothing but the link, and
// withdrawn. A hostile page tries to reach ghostdev from the frame and from the share link: the
// page over it, cookies, storage, the API, the network, the address of the window. Screenshots
// PREFIX-STEP-WIDTH.png (default /tmp/ghostdev-artifacts). Desktop Chromium, not a phone.
// Exit status: 0 when all of it held.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!entry || !origin) { console.error('ui-artifacts-check: run it through scripts/ui-stack.sh --open --demo --ttyd --fake-agent --fake-clis -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-artifacts');
const q = JSON.stringify;

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body && q(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const { id: ws } = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'fake' });
let found = null;
for (const end = Date.now() + 30000; !(found = (await api('GET', '/workspaces')).find((w) => w.id === ws && w.status === 'ready'));) {
  if (Date.now() > end) throw new Error('the workspace was never ready');
  await new Promise((r) => setTimeout(r, 200));
}
const env = (name) => readFileSync(join(work, 'state', 'run', found.sessions[0], 'env', name), 'utf8');
const agent = { PATH: process.env.PATH, GHOSTDEV_URL: env('GHOSTDEV_URL'), GHOSTDEV_WS: ws, GHOSTDEV_TOKEN: env('GHOSTDEV_TOKEN') };
let status = 0;
const expect = (what, ok, detail = '') => { console.log(`${ok ? 'ok' : 'NOT OK'} ${what}`); if (!ok) { console.log(detail); status = 1; } };
const cli = (...words) => spawnSync(process.execPath, [join(here, '..', 'bin', 'ghostdev'), 'artifact', ...words], { cwd: found.path, env: agent, encoding: 'utf8' });
const publish = (...words) => {
  const r = cli('publish', ...words);
  const id = /artifact (\w{8})/.exec(r.stdout)?.[1];
  if (r.status || !id) throw new Error(`publish ${words}: ${r.status} ${r.stdout} ${r.stderr}`);
  return id;
};
const write = (path, text) => { const file = join(found.path, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

write('site/index.html', `<!doctype html><title>Shop mock-up</title><link rel="stylesheet" href="site.css"><h1>Shop</h1><p id="said">no script</p>
<script src="app.js"></script><script type="module" src="part.mjs"></script><img src="dot.svg" alt="" width="40">`);
write('site/site.css', 'h1 { color: rgb(1, 2, 3); font: 700 32px serif; }');
write('site/app.js', `document.getElementById('said').textContent = 'script ran';`);
write('site/part.mjs', `addEventListener('load', () => parent.postMessage({ site: document.getElementById('said').textContent, color: getComputedStyle(document.querySelector('h1')).color, img: document.querySelector('img').naturalWidth }, '*'));`);
write('site/dot.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="teal"/></svg>');
write('hostile.html', `<!doctype html><title>Hostile</title><h1>Hostile</h1><pre id="log"></pre><script>
(async () => {
  const got = {};
  const t = async (name, fn) => { try { got[name] = String(await fn()); } catch (e) { got[name] = 'refused'; } };
  await t('origin', () => self.origin);
  await t('parent', () => { if (parent === self) throw 0; return parent.document.title; });
  await t('cookie', () => document.cookie);
  await t('storage', () => localStorage.length);
  await t('read', async () => (await fetch('/api/sessions')).status);
  await t('write', async () => (await fetch('/api/sessions/send', { method: 'POST', mode: 'no-cors', body: '{}' })).type);
  await t('image', () => new Promise((yes, no) => { const i = new Image(); i.onload = yes; i.onerror = no; i.src = '/ghost-mark.png?leak'; document.body.append(i); }));
  await t('script', () => new Promise((yes, no) => { const s = document.createElement('script'); s.onload = yes; s.onerror = no; s.src = '/api/sessions'; document.body.append(s); }));
  await t('outside', () => new Promise((yes, no) => { const i = new Image(); i.onload = yes; i.onerror = no; i.src = 'http://127.0.0.1:9/x.png'; }));
  await t('frame', () => new Promise((yes) => { const f = document.createElement('iframe'); f.src = '/'; f.onload = () => { try { yes(f.contentDocument ? 'open' : 'refused'); } catch (e) { yes('refused'); } }; document.body.append(f); setTimeout(() => yes('refused'), 1500); }));
  await t('popup', () => { if (!open('/')) throw 0; return 'opened'; });
  await t('top', () => { if (parent === self) throw 0; top.location.href = '/offline.html'; return 'set'; });
  document.getElementById('log').textContent = JSON.stringify(got);
  document.documentElement.dataset.done = '1';
  parent.postMessage({ hostile: got }, '*');
})();
</script>`);
write('chart.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120"><rect width="300" height="120" fill="#234"/><rect x="20" y="40" width="40" height="80" fill="#fc6"/></svg>');

const holds = (what, js, ms = 15000) => `(async () => { let last; for (const end = Date.now() + ${ms}; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) { try { if (await (${js})) return ${q('ok: ' + what)}; } catch (e) { last = e; } } throw new Error(${q('not so: ' + what)} + ' ' + (last || '') + ' | ' + (document.querySelector('.ar-view')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300)); })()`;
const noOverflow = `(() => { const w = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth); if (w > innerWidth + 1) throw new Error('sideways overflow: ' + w); return 'fits'; })()`;
const small = `(() => { const bad = [...document.querySelectorAll('.ar-view button, .ar-view select, .ar-share-dialog button')].filter((b) => b.offsetParent && (b.offsetHeight < 40 || b.offsetWidth < 40)).map((b) => b.className + ' ' + b.offsetWidth + 'x' + b.offsetHeight); if (matchMedia('(pointer: coarse)').matches && bad.length) throw new Error('too small for a finger: ' + bad.join(', ')); return 'sizes fit'; })()`;
const listen = `(addEventListener('message', (e) => { (window.__heard ||= []).push({ data: e.data, origin: e.origin }); }), 'listening')`;
const heard = (what) => `(window.__heard || []).find((m) => m.data && m.data.${what})`;
const frameIs = (kind) => holds(`the frame shows ${kind}`, `document.querySelector('.ar-frame.is-${kind}')?.sandbox.length && !document.querySelector('.ar-frame').sandbox.contains('allow-same-origin')`);
const panel = `import('/js/workbench/index.js').then(async (m) => { m.select(${q(ws)}); (await import('/js/panels/host.js')).open('artifacts'); return 'panel'; })`;
const row = (id) => `.ar-row[data-artifact="${id}"]`;
const type = (text) => ['--click', '.ar-form textarea', '--type', text];
const EXPECTED = ['--allow', 'Content Security Policy|content security policy|sandbox|Blocked|blocked|ERR_BLOCKED|cross-origin|CORS|artifacts/page/[^ ]* 404|api/sessions|ghost-mark|127.0.0.1:9/|offline.html'];
const shot = (address, width, steps, options = []) => {
  const r = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), address, '--width', width, '--timeout', '90000', ...EXPECTED, ...options, ...steps], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status) { console.log(r.stdout, r.stderr); status = Math.max(status, r.status); }
  try { return JSON.parse(r.stdout); } catch (e) { return { evals: [] }; }
};

for (const width of option('--width', '1440,390').split(',')) {
  write('report.md', `# Import report (${width})\n\nFirst **draft**, see [the docs](https://example.com/x).\n\n| File | Rows |\n|---|--:|\n| orders.csv | 1204 |\n\n- [x] parsed\n- [ ] checked\n\n<script>document.title = 'ran'</script>\n`);
  const site = publish('site');
  const report = publish('report.md');
  write('report.md', `# Import report (${width})\n\nSecond version.\n`);
  publish('report.md', '--title', `Import report ${width}`);
  const chart = publish('chart.svg', '--title', `Chart ${width}`);
  const hostile = publish('hostile.html');
  const before = (await api('GET', '/artifacts')).artifacts.length;

  const steps = [
    '--eval', listen,
    // The notice leads there.
    '--sleep', '1500', '--click', '#inbox-button', '--wait', '#inbox-pop:popover-open .notice', '--eval', holds('the notice says what was published', `/Published|Publi/.test(document.querySelector('#inbox-list').innerText)`),
    '--sleep', '300', '--click', '#inbox-list .notice button', '--wait', '.ar-frame',
    '--eval', panel, '--click', '.ar-bar .iconbtn', '--wait', row(report), '--sleep', '300', '--eval', noOverflow, '--eval', small, '--shot', `${out}-list`,
    // A document, and its first version.
    '--click', row(report), '--wait', '.ar-frame', '--eval', frameIs('markdown'), '--sleep', '600', '--eval', noOverflow, '--eval', small, '--shot', `${out}-document`,
    '--eval', `(() => { const s = document.querySelector('.ar-versions'); s.value = s.options[s.options.length - 1].value; s.dispatchEvent(new Event('change')); return 'older'; })()`,
    '--eval', holds('the older version is asked for', `document.querySelector('.ar-frame')?.title.endsWith(document.querySelector('.ar-versions').value)`), '--sleep', '600', '--shot', `${out}-older`,
    // Say something about it.
    '--click-if', '.ar-toggle[aria-expanded="false"]', ...type('Add the total, please'), '--click', '.ar-form [type=submit]', '--wait', '.ar-comment', '--eval', holds('the comment is unread', `/not read yet/.test(document.querySelector('.ar-comment:last-child').innerText)`),
    '--eval', noOverflow, '--eval', small, '--shot', `${out}-comment`,
    // HTML with its own files.
    '--click', '.ar-bar .iconbtn', '--click', row(site), '--eval', frameIs('site'), '--eval', holds('its script, module, style and picture work', `${heard('site')}?.data.site === 'script ran' && ${heard('site')}.data.color === 'rgb(1, 2, 3)' && ${heard('site')}.data.img > 0`),
    '--eval', holds('and it is in an origin apart', `${heard('site')}.origin === 'null'`), '--sleep', '300', '--shot', `${out}-site`,
    '--click', '.ar-bar .iconbtn', '--click', row(chart), '--eval', frameIs('image'), '--sleep', '500', '--shot', `${out}-picture`,
    // One that wants more.
    '--click', '.ar-bar .iconbtn', '--click', row(hostile), '--eval', holds('the hostile page has tried', heard('hostile')), '--eval', `'HOSTILE ' + JSON.stringify(${heard('hostile')}.data.hostile)`,
    '--eval', holds('the app is where it was', `document.querySelector('.ar-frame') && location.pathname === '/'`), '--shot', `${out}-hostile`,
    // Share: off, on, a link, its address.
    '--click', '.ar-share-button', '--wait', '.ar-share-dialog[open]', '--sleep', '200', '--shot', `${out}-share-off`, '--click-if', '.ar-links-on', '--wait', '.ar-create', '--click', '.ar-create', '--wait', '.ar-link .ar-url',
    '--eval', noOverflow, '--eval', small, '--shot', `${out}-share`, '--eval', `'LINK ' + document.querySelector('.ar-link .ar-url').value`,
    '--eval', `(document.querySelector('.ar-share-dialog').close(), 'closed')`, '--sleep', '200',
    ...(Number(width) > 800 ? ['--click', '.ar-large', '--eval', holds('it opens next to the terminal', `[...document.querySelectorAll('.ar-view')].some((v) => !v.closest('#right') && v.querySelector('.ar-frame'))`), '--sleep', '500', '--shot', `${out}-large`] : []),
  ];
  const seen = shot(entry, width, steps);
  const said = (name) => seen.evals.map((e) => String(e.value)).find((v) => v.startsWith(name + ' '))?.slice(name.length + 1);
  // `image` is not in the list: the policy's 'self' is the server's address, so ghostdev's public
  // static files (its logo) do load. The API behind that address refuses the page: `script`, `read`.
  const safe = (tried, top) => tried && ['parent', 'cookie', 'storage', 'read', 'write', 'script', 'outside', 'frame', 'popup', ...(top ? [] : ['top'])].every((k) => tried[k] === 'refused') && tried.origin === 'null';
  const tried = JSON.parse(said('HOSTILE') || 'null');
  expect(`${width}: from the frame it reached nothing`, safe(tried), q(tried));
  const read = cli('comments', report).stdout;
  expect(`${width}: the agent reads the comment`, /on version 1  \(new\)\n {4}Add the total, please/.test(read), read);

  const link = said('LINK');
  expect(`${width}: a link was made`, /\/api\/artifacts\/page\/[\w-]{43}\/$/.test(link || ''), link);
  if (link) {
    const alone = shot(link, width, ['--wait', 'html[data-done="1"] #log', '--eval', `'HOSTILE ' + document.getElementById('log').textContent`, '--shot', `${out}-shared`]);
    const there = JSON.parse(alone.evals.map((e) => String(e.value)).find((v) => v.startsWith('HOSTILE '))?.slice(8) || 'null');
    expect(`${width}: from the link it reached nothing`, safe(there, true), q(there));
    const { artifacts } = await api('GET', '/artifacts');
    const shared = artifacts.find((a) => a.id === hostile);
    await api('POST', '/artifacts/unshare', { id: hostile, link: shared.links[0].id });
    const ended = await fetch(link, { headers: { Connection: 'close' } });
    expect(`${width}: a withdrawn link is gone`, ended.status === 404, ended.status);
  }
  // Deleting asks first.
  shot(entry, width, ['--eval', panel, '--click', row(chart), '--click', '.ar-more', '--wait', '.menu .danger', '--click', '.menu .danger', '--wait', 'dialog[open] .btn.danger', '--sleep', '200', '--shot', `${out}-delete`, '--click', 'dialog[open] .btn.danger',
    '--eval', holds('it is gone from the list', `document.querySelector('.ar-list button') && !document.querySelector('${row(chart).replace(/"/g, '\\"')}')`)]);
  expect(`${width}: one was deleted`, (await api('GET', '/artifacts')).artifacts.length === before - 1);
  await api('POST', '/artifacts/links', { enabled: false });
}
process.exit(status);
