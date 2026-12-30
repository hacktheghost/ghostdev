#!/usr/bin/env node
// Gives files to agents as a person does, and lets an agent ask for them. Run it in a throwaway
// stack with terminals:
//
//   scripts/ui-stack.sh --ttyd --open --demo --fake-clis -- node scripts/ui-files-drop-check.mjs [--out PREFIX] [--width 1440,390]
//
// Files are dragged in with the browser's own drag events (Input.dispatchDragEvent) and chosen
// in its file picker. At each width: a file and a folder dropped on a terminal, on the chat, on the
// file explorer (desktop) and on a workspace of the sidebar; a screenshot pasted in the terminal;
// then the "agent", a shell of the workspace, runs `ghostdev files request`: its card, the
// dialog, a file of the wrong kind, the right one, and what the command printed; one request
// declined; one file offered. Screenshots PREFIX-STEP-WIDTH.png (default /tmp/ghostdev-files).
// Desktop Chromium, not a phone and not the desktop app. Exit status: 0 when all of it held.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files, UI_STACK_TTYD: ttyd } = process.env;
if (ttyd !== '1') { console.error('ui-files-drop-check: run it through scripts/ui-stack.sh --ttyd --open --demo --fake-clis -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-files');

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// An agent with Claude Code's message box, which holds what is typed: ghostdev looks for that box
// before it puts anything in (server/lib/typing-guard.js).
const claude = join(work, 'bin', 'claude');
writeFileSync(join(work, 'agent.cjs'), `
let text = '';
const draw = () => { const rule = '\u2500'.repeat(Math.min(60, process.stdout.columns - 1)); process.stdout.write('\\x1b[2J\\x1b[H\u25cf Ready.\\r\\n\\r\\n' + rule + '\\r\\n\u276f ' + text + '\\r\\n' + rule + '\\r\\n  ? for shortcuts'); };
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004h');
process.stdin.on('data', (d) => {
  text += d.toString().replace(/\\x1b\\[20[01]~|[\\r\\n]/g, '');
  const asks = /ask-(\\d+)!/.exec(text);
  if (asks) {
    text = '';
    const out = require('fs').openSync(process.env.HOME + '/agent-' + asks[1] + '.txt', 'w');
    require('child_process').spawn(process.execPath, [process.argv[2], 'files', 'request', 'The logo as SVG, for the header', '--accept', '.svg'], { stdio: ['ignore', out, out] });
  }
  draw();
});
process.stdout.on('resize', draw);
draw();
`);
writeFileSync(claude, `#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\nexec '${process.execPath}' '${join(work, 'agent.cjs')}' '${join(here, '..', 'bin', 'ghostdev')}'\n`);
chmodSync(claude, 0o755);
const give = join(work, 'give');
mkdirSync(join(give, 'assets', 'img'), { recursive: true });
writeFileSync(join(give, 'assets', 'readme.txt'), 'assets\n');
writeFileSync(join(give, 'assets', 'img', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
writeFileSync(join(give, 'orders march.csv'), 'id,total\n1,20\n');
writeFileSync(join(give, 'server.log'), 'GET / 500\n'.repeat(400000));
writeFileSync(join(give, 'photo.png'), readFileSync(join(here, '..', 'web', 'ghost-mark.png')));
const at = (...names) => names.map((name) => join(give, name)).join('|');

const { id } = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === id && w.status === 'ready'));
let agent = ws.sessions[0];
const { session: shell } = await api('POST', '/workspaces/terminal', { id, agent: 'shell' });
const cli = `'${process.execPath}' '${join(here, '..', 'bin', 'ghostdev')}' files`;
const q = JSON.stringify;
const file = (name) => join(files, name);
const run = (command, to) => `fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: ${q(JSON.stringify({ s: shell, text: `cd '${ws.path}'; ${cli} ${command} > '${file(to)}' 2>&1; echo "exit $?" >> '${file(to)}'`, enter: true }))} }).then((r) => r.status)`;
const holds = (what, js, ms = 15000) => `(async () => { for (const end = Date.now() + ${ms}; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await (${js})) return ${q('ok: ' + what)}; throw new Error(${q('not so: ' + what)} + ' | ' + [...document.querySelectorAll('.dr-card, .dr-dialog .dr-status, .toast, .cv.on')].map((c) => c.innerText.replace(/\\s+/g, ' ')).join(' / ')); })()`;
const shows = (session, text) => `fetch('/api/sessions/peek?s=${session}&lines=60', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.json()).then((r) => r.text.replace(/\\n/g, '').includes(${q(text)}))`;
const open = (session) => `import('/js/workbench/index.js').then((m) => { m.select(${q(id)}); m.openSession(${q(session)}); return m.activeSession(); })`;
const ready = holds('the terminal is up', `!!document.querySelector('iframe.content.terminal.on')?.contentWindow.term`);
const said = (state) => holds(`a card says ${state}`, `!!document.querySelector('.dr-card[data-state=${state}]')`);
const quiet = `(document.querySelectorAll('.dr-card').forEach((c) => c.dismiss()), 'cards dismissed')`;
const onChat = (yes) => holds(yes ? 'the chat is in front' : 'the terminal is in front', `(() => { const chat = [...document.querySelectorAll('.cv-input')].some((el) => el.offsetParent); if (chat !== ${yes}) (chat ? [...document.querySelectorAll('.cv-faces .seg:not(.on)')].find((b) => b.offsetParent) : [...document.querySelectorAll('.cv-switch')].find((b) => b.offsetParent))?.click(); return chat === ${yes}; })()`);
const noOverflow = `(() => { const w = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth); if (w > innerWidth + 1) throw new Error('sideways overflow: ' + w); return 'fits'; })()`;
const small = `(() => { const bad = [...document.querySelectorAll('.dr-ask button, .dr-dialog button, .dr-card button')].filter((b) => b.offsetParent && (b.offsetHeight < 40 || b.offsetWidth < 40)).map((b) => b.className + ' ' + b.offsetWidth + 'x' + b.offsetHeight); if (matchMedia('(pointer: coarse)').matches && bad.length) throw new Error('too small for a finger: ' + bad.join(', ')); return 'sizes fit'; })()`;
const PASTE = `(() => { const doc = document.querySelector('iframe.content.terminal.on').contentDocument; const data = new DataTransfer(); data.items.add(new File([new Uint8Array([137,80,78,71,13,10,26,10,0,0])], 'image.png', { type: 'image/png' })); doc.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); return 'pasted'; })()`;

let status = 0;
const expect = (what, ok, detail) => { console.log(`${ok ? 'ok' : 'NOT OK'} ${what}`); if (!ok) { console.log(detail); status = 1; } };
for (const width of option('--width', '1440,390').split(',')) {
  const phone = Number(width) <= 480;
  // A new one each time: after a while the chat gives up on an agent that reports nothing.
  if (status || width !== option('--width', '1440,390').split(',')[0]) ({ session: agent } = await api('POST', '/workspaces/terminal', { id, agent: 'claude' }));
  const term = 'iframe.content.terminal.on';
  const steps = [
    '--eval', open(agent), '--eval', onChat(false), '--eval', ready, '--sleep', '500',
    // On a terminal.
    '--drag', `${term}|${at('server.log')}`, '--shot', `${out}-over-terminal`,
    '--drop', `${term}|${at('server.log', 'assets')}`, '--eval', said('done'), '--eval', noOverflow, '--shot', `${out}-dropped`,
    '--eval', holds('the paths are in the terminal', `${shows(agent, '.ghostdev/inbox/server')}.then(async (a) => a && await ${shows(agent, '.ghostdev/inbox/assets')})`), '--eval', quiet,
    '--eval', PASTE, '--eval', holds('a pasted screenshot has a path', shows(agent, 'inbox/pasted-')), '--eval', quiet,
    // On the chat: into the message box, nothing in the terminal.
    '--eval', onChat(true), '--eval', `(() => { const i = document.querySelector('.cv-input'); i.value = 'Look at'; i.dispatchEvent(new Event('input')); i.setSelectionRange(7, 7); return 'typed'; })()`,
    '--drag', `.cv.on|${at('photo.png')}`, '--shot', `${out}-over-chat`,
    '--drop', `.cv.on|${at('photo.png')}`, '--eval', holds('the path is in the message', `/^Look at \\S*inbox\\/photo(-\\d+)?\\.png $/.test(document.querySelector('.cv-input').value)`),
    '--sleep', '300', '--eval', noOverflow, '--shot', `${out}-chat`, '--eval', quiet,
    '--click', '.cv.on .cv-attach', '--files', at('orders march.csv'), '--eval', holds('the picker works too', `/orders march/.test(document.querySelector('.cv-input').value)`), '--eval', quiet,
    '--eval', `(() => { const i = document.querySelector('.cv-input'); i.value = ''; i.dispatchEvent(new Event('input')); return 'emptied'; })()`,
    // The agent itself asks while its chat is in front; a drop on the chat answers it.
    '--eval', `fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: ${q(JSON.stringify({ s: agent, text: `ask-${width}!` }))} }).then((r) => r.status)`,
    '--wait', '.cv.on .dr-ask', '--sleep', '1200', '--eval', noOverflow, '--eval', small, '--shot', `${out}-asked-chat`,
    '--drop', `.cv.on .cv-threadwrap|${at('assets/img/logo.svg')}`, '--wait', '.dr-dialog[open] .dr-staged li', '--click', '.dr-buttons [type=submit]',
    '--eval', holds('answered from the chat', `!document.querySelector('.cv.on .dr-ask') && !document.querySelector('.dr-dialog[open]')`),
 '--eval', onChat(false),
    // In the file explorer: into that folder, and into the one under the pointer.
    '--eval', `import('/js/panels/host.js').then((m) => { m.open('files'); return 'files'; })`, '--wait', '#files-list',
    '--drag', `#files|${at('server.log')}`, '--shot', `${out}-over-files`,
    '--drop', `#files|${at('assets', 'orders march.csv')}`, '--wait', '.file.dir[data-name^="assets"]',
    '--drag', `.file.dir[data-name^="assets"]|${at('photo.png')}`, '--shot', `${out}-over-folder`,
    '--drop', `.file.dir[data-name^="assets"]|${at('photo.png')}`,
    '--eval', holds('the file is in the folder', `(async () => { const l = await (await fetch('/api/fs/list?path=demo/' + document.querySelector('.file.dir[data-name^="assets"]').dataset.name)).json(); return l.entries.some((e) => e.name.startsWith('photo')); })()`),
    ...(phone ? ['--eval', `import('/js/panels/host.js').then((m) => { m.close(); return 'closed'; })`] : [
      // The explorer's own files: their path, no copy.
      '--eval', `(() => { const data = new DataTransfer(); data.setData('application/x-ghostdev-path', 'demo/greet.js'); const doc = document.querySelector('${term}').contentDocument; for (const type of ['dragover', 'drop']) doc.body.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true })); return 'dragged'; })()`,
      '--eval', holds('a file of the explorer gives its path', shows(agent, 'demo/greet.js')),
      '--drag', `.item.is-workspace|${at('photo.png')}`, '--shot', `${out}-over-row`,
      '--drop', `.item.is-workspace|${at('photo.png')}`, '--eval', said('done'), '--eval', quiet]),

    // An agent asks.
    '--eval', open(shell), '--eval', ready, '--sleep', '500',
    '--eval', run(`request "The export the import fails on, to reproduce the error. <b>Not</b> the whole database, please." --accept .csv,image/* --max 2`, `asked-${width}.txt`),
    '--wait', '.dr-ask', '--sleep', '400', '--eval', holds('the session waits for the user', `import('/js/core/store.js').then((m) => m.session(${q(shell)})?.waitingFor === 'files')`), '--eval', noOverflow, '--eval', small, '--shot', `${out}-asked`,
    '--eval', holds('what the agent wrote is text', `document.querySelector('.dr-what').textContent.includes('<b>Not</b>') && !document.querySelector('.dr-what b')`),
    '--eval', `(document.querySelector('#inbox-pop').showPopover(), 'inbox')`, '--wait', '#inbox-list .notice', '--sleep', '300', '--shot', `${out}-inbox`, '--click', '#inbox-list .notice button', '--wait', '.dr-dialog[open]',
    '--eval', holds('the drop zone has the focus', `document.activeElement.matches('.dr-zone')`), '--eval', noOverflow, '--eval', small, '--shot', `${out}-dialog`,
    '--click', '.dr-zone', '--files', at('server.log'), '--eval', holds('another kind is pointed out', `document.querySelector('.dr-staged .is-odd') && /anyway/i.test(document.querySelector('.dr-buttons [type=submit]').textContent)`), '--eval', small, '--shot', `${out}-odd`,
    '--click', '.dr-staged .iconbtn', '--drag', `.dr-dialog[open]|${at('orders march.csv')}`, '--shot', `${out}-over-dialog`, '--drop', `.dr-dialog[open]|${at('orders march.csv', 'photo.png')}`, '--wait', '.dr-staged li',
    '--click', '.dr-form textarea', '--type', 'Only March', '--eval', noOverflow, '--shot', `${out}-staged`,
    '--click', '.dr-buttons [type=submit]', '--eval', holds('the dialog closes', `!document.querySelector('.dr-dialog[open]')`), '--eval', holds('the card goes', `!document.querySelector('.dr-ask')`),
    '--sleep', '1500',

    '--eval', run('request "A certificate" --optional', `declined-${width}.txt`), '--wait', '.dr-ask', '--click', '.dr-ask .dr-actions .btn:not(.primary)', '--wait', '.dr-dialog[open]', '--type', 'We have none', '--shot', `${out}-decline`,
    '--click', '.dr-buttons [type=submit]', '--eval', holds('declined', `!document.querySelector('.dr-dialog[open]')`), '--sleep', '1500',
    '--eval', run('offer greet.js --title "The new greeting"', `offered-${width}.txt`), '--wait', '.dr-ask.is-offer', '--sleep', '300', '--eval', small, '--shot', `${out}-offer`,
    '--eval', `(document.querySelector('#ghost-fab').click(), 'ghost')`, '--sleep', '500', '--shot', `${out}-ghost`,
    '--eval', `(document.querySelector('#ghost-panel:not([hidden])') && document.querySelector('.gh-head .iconbtn:last-child').click(), 'closed')`,
    '--click', '.dr-stack .dr-ask .iconbtn', '--eval', holds('dismissed', `!document.querySelector('.dr-ask')`),
  ];
  const result = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '150000', '--allow', 'chat/steps.* 404', '--allow', 'drops/finish.* 409', ...steps], { stdio: 'inherit' });
  if (result.status) status = Math.max(status, result.status);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '(nothing)');
  const asked = read(`asked-${width}.txt`);
  const lines = asked.split('\n');
  expect(`${width}: the command printed the paths, the note and success`, /inbox\/orders march(-\d+)?\.csv$/.test(lines[0]) && existsSync(lines[0]) && /inbox\/photo(-\d+)?\.png$/.test(lines[1]) && asked.includes('the user says: Only March') && asked.includes('exit 0'), asked);
  const home = join(work, 'home', `agent-${width}.txt`);
  expect(`${width}: the agent that asked from its own session got the path`, existsSync(home) && /inbox\/logo(-\d+)?\.svg\n$/.test(readFileSync(home, 'utf8')), existsSync(home) ? readFileSync(home, 'utf8') : `no ${home}`);
  expect(`${width}: declining says why, and has its own status`, /declined: We have none/.test(read(`declined-${width}.txt`)) && /exit 8/.test(read(`declined-${width}.txt`)), read(`declined-${width}.txt`));
  expect(`${width}: the offer was made`, /offered to the user: greet\.js[^]*exit 0/.test(read(`offered-${width}.txt`)), read(`offered-${width}.txt`));
}
const seen = spawnSync('git', ['-C', ws.path, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout;
expect('git sees none of it but what was put into the project', !/\.ghostdev/.test(seen), seen);
process.exit(status);
