#!/usr/bin/env node
// An agent without a workspace (docs/workspaces.md), on a desktop and on a phone, in English and in
// Spanish: the "+" of Sessions offers a terminal or an agent, a model provider among them with the
// note of its mode; it starts in a folder, is listed under Sessions with its mark and state, and is
// gone when it is ended; a spent cap opens the dialog again with what was typed; `ghostdev agent
// start` in an open terminal makes that terminal the agent's, and the key is not on its screen.
//
//   scripts/ui-stack.sh --open --demo --fake-provider --ttyd -- node scripts/ui-agent-session-check.mjs [--out PREFIX] [--width 1440,390]
//
// Exit status: 0, or 1 when a check failed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_PROVIDER_KEY: key } = process.env;
if (!origin || !files || !key) { console.error('ui-agent-session-check: run it as its first lines say'); process.exit(2); }
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const out = arg('--out', '/tmp/ghostdev-agent-session');
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got)}`); if (!ok) failures.push(what); };
async function call(method, path, body) {
  const ask = () => fetch(`${origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Ghostdev': '1' }, body: body ? JSON.stringify(body) : undefined });
  const res = await ask().catch(ask);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
}
// The refusal for the cap, and a folder that is no repository, which the Changes panel says in words.
const EXPECTED = '/api/(workspaces/create|git/(status|forge)\\?\\S+) 409';
const started = async () => (await call('GET', '/workspaces')).filter((w) => w.loose);
function browse(width, ...steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '120000', '--allow', 'tty', '--allow', EXPECTED, ...steps.flat(Infinity)], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); failures.push(`the browser at ${width}`); }
  const seen = {};
  const walk = (n) => { if (n && typeof n === 'object') { if (n.value?.mark) seen[n.value.mark] = n.value.at; else Object.values(n).forEach(walk); } };
  try { walk(JSON.parse(run.stdout)); } catch { failures.push('the browser report'); }
  return seen;
}
const evaluate = (js) => ['--eval', `(async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); ${js} })()`];
const read = (mark, js) => evaluate(`return { mark: ${JSON.stringify(mark)}, at: await (async () => { ${js} })() };`);
const shot = (name) => ['--shot', `${out}-${name}`];
const drawer = (width) => (Number(width) > 480 ? [] : [evaluate(`const m = await import('/js/app/shell.js'); if (!document.body.classList.contains('sidebar-open')) m.revealSidebar(); await wait(500);`)]);
const shut = (width) => (Number(width) > 480 ? [] : [evaluate(`(await import('/js/app/shell.js')).closeDrawer(); await wait(400);`)]);
const rows = (tree) => `[...document.querySelectorAll('#${tree} [role=treeitem]')].map((e) => ({ name: e.querySelector('.item-name').textContent, sub: e.querySelector('.item-sub').textContent, mark: !e.querySelector('.item-line > :first-child').hidden, cls: e.className }))`;
const side = `return { shown: !!document.querySelector('#side-sessions').getClientRects().length, none: document.getElementById('none-sessions').textContent, sessions: ${rows('session-tree')}, workspaces: ${rows('ws-tree')}, n: document.querySelector('#fold-sessions .side-n').textContent, wide: document.documentElement.scrollWidth > innerWidth };`;
const plus = evaluate(`document.getElementById('side-new-session').click(); await wait(300);`);
const menu = `return [...document.querySelectorAll('.menu [role^=menuitem]')].map((b) => b.innerText.trim());`;
const pick = (text) => evaluate(`[...document.querySelectorAll('.menu [role^=menuitem]')].find((b) => b.innerText.includes(${JSON.stringify(text)})).click(); await wait(700);`);
const dialog = `const d = document.getElementById('new-session'), v = (id) => document.getElementById(id); return d && { agent: v('ns-agent').value, agents: [...v('ns-agent').options].map((o) => o.value), mode: v('ns-permission').value, text: d.innerText, path: v('ns-path').value, prompt: v('ns-prompt').value, error: d.querySelector('.form-error').hidden ? '' : d.querySelector('.form-error').innerText, wide: d.scrollWidth > d.clientWidth + 1, fits: d.getBoundingClientRect().right <= innerWidth && d.getBoundingClientRect().bottom <= innerHeight };`;
const set = (id, value, event = 'change') => evaluate(`const e = document.getElementById('${id}'); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('${event}', { bubbles: true })); await wait(300);`);
const start = [evaluate(`document.getElementById('ns-start').click();`), '--sleep', '5000'];
const es = evaluate(`(await import('/js/i18n/index.js')).setLang('es'); await wait(600);`);

await call('POST', '/providers/save', { preset: 'deepseek', key, peak: null });
await call('POST', '/projects/add', { path: 'demo' });
const command = `${process.execPath} ${join(here, '..', 'bin', 'ghostdev')} agent start deepseek --mode auto --state-dir ${join(dirname(files), 'state')}`;

for (const width of arg('--width', '1440,390').split(',')) {
  console.log(`\n${width} px`);
  await call('POST', '/providers/save', { id: 'deepseek', caps: { day: 100 } });
  let seen = browse(width, '--sleep', '1500', shut(width), read('page', `return [...document.querySelectorAll('.is-start .btn')].map((b) => b.innerText.trim());`), shot(`1-start`), drawer(width), read('empty', side), plus, read('menu', menu), shot('2-menu'),
    pick('DeepSeek'), read('dialog', dialog), set('ns-permission', 'auto'), read('auto', dialog), set('ns-path', join(files, 'demo')), set('ns-prompt', 'hello', 'input'), shot('3-dialog'), start,
    read('view', `return { title: document.title, tabs: document.querySelectorAll('.tab').length, frame: !!document.querySelector('iframe.terminal.on') };`), drawer(width), read('side', side), shot('4-started'),
    '--key', 'Escape', evaluate(`(await import('/js/palette/index.js')).openPalette(); await wait(300); const i = document.querySelector('#palette input'); i.value = 'deepseek'; i.dispatchEvent(new Event('input', { bubbles: true })); await wait(300);`), read('palette', `return [...document.querySelectorAll('.palette-item')].map((e) => e.innerText.replace(/\\n+/g, ' | '));`), shot('5-palette'));
  expect('the start page offers an agent beside a terminal', seen.page?.includes('New agent session') && seen.page.includes('New terminal'), seen.page);
  expect('Sessions is there while empty, and says so', seen.empty?.shown && seen.empty.none === 'No open sessions.' && !seen.empty.sessions.length, seen.empty);
  expect('its "+": a terminal, or an agent, DeepSeek among them', seen.menu?.[0] === 'Terminal' && seen.menu.some((x) => /^Claude Code/.test(x)) && seen.menu.some((x) => /^DeepSeek/.test(x)), seen.menu);
  expect('the dialog has the one that was chosen, and fits', seen.dialog?.agent === 'deepseek' && seen.dialog.agents.includes('claude') && !seen.dialog.agents.includes('shell') && !seen.dialog.wide && seen.dialog.fits, seen.dialog);
  expect('with the note of the provider about its mode', seen.auto?.mode === 'auto' && seen.auto.text !== seen.dialog.text && /auto mode/i.test(seen.auto.text), seen.auto?.text);
  const [ws] = await started();
  expect('it runs in that folder', ws?.agent === 'deepseek' && ws.path === join(files, 'demo') && ws.sessions.length === 1, ws);
  expect('and is on screen', seen.view?.tabs === 1 && seen.view.frame && /DeepSeek/.test(seen.view.title), seen.view);
  expect('under Sessions, with its mark, and not among the workspaces', seen.side?.sessions.length === 1 && seen.side.sessions[0].name === 'DeepSeek' && seen.side.sessions[0].mark && !seen.side.workspaces.some((r) => /DeepSeek/.test(r.name)) && seen.side.n === '1' && !seen.side.wide, seen.side);
  expect('the palette finds it, and how to start another', seen.palette?.some((x) => /New session with DeepSeek/.test(x)) && seen.palette.length > 1, seen.palette);

  await call('POST', '/providers/test', { id: 'deepseek' });
  await call('POST', '/providers/save', { id: 'deepseek', caps: { day: 0.0000001 } });
  seen = browse(width, '--sleep', '1500', es, drawer(width), read('side', side), plus, read('menu', menu), shot('6-menu-es'), pick('DeepSeek'), set('ns-permission', 'auto'), set('ns-prompt', 'hola', 'input'), start, read('refused', dialog), shot('7-cap-es'));
  expect('in Spanish: no key without its text', !/\bns_|scp_|or_[a-z]|\bnull\b/.test(JSON.stringify([seen.menu, seen.refused, seen.side])) && /Nueva sesión de agente/.test(seen.refused?.text) && seen.menu?.some((x) => /^DeepSeek/.test(x)), [seen.menu, seen.refused?.text]);
  expect('a spent cap: said in the dialog, with what was typed still there', /DeepSeek/.test(seen.refused?.error) && seen.refused.prompt === 'hola' && (await started()).length === 1, seen.refused);

  await call('POST', '/providers/save', { id: 'deepseek', caps: { day: 100 } });
  seen = browse(width, '--sleep', '1500', shut(width), evaluate(`const wb = await import('/js/workbench/index.js'); wb.select(wb.SESSIONS); wb.newLooseSession();`), '--wait', 'iframe.terminal.on', '--sleep', '3500',
    evaluate(`document.querySelector('iframe.terminal.on').contentWindow.term.input(${JSON.stringify(`cd ${files} && ${command}\r`)}); await wait(9000);`),
    read('view', `const wb = await import('/js/workbench/index.js'), store = await import('/js/core/store.js'); const f = document.querySelector('iframe.terminal.on'), b = f?.contentWindow.term?.buffer.active; const text = b ? Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('\\n') : ''; return { loose: !!wb.currentWorkspace()?.loose, tabs: document.querySelectorAll('.tab').length, left: wb.looseTabs().length, key: text.includes(${JSON.stringify(key)}), text: text.slice(-600), plain: store.looseSessions().length };`), shot('8-here'), drawer(width), read('side', side), shot('9-here-side'));
  expect('"ghostdev agent start" in a terminal: it is the agent\'s now, and still on screen', seen.view?.loose && seen.view.tabs === 1 && seen.view.left === 0 && seen.view.plain === 0, seen.view);
  expect('the key is not on its screen', seen.view && !seen.view.key);
  expect('it is the second one under Sessions', seen.side?.sessions.map((r) => r.name).join() === 'DeepSeek,DeepSeek 2' && seen.side.sessions.every((r) => r.mark), seen.side);

  for (const w of await started()) {
    seen = browse(width, '--sleep', '1500', drawer(width), evaluate(`document.querySelector('[data-key="w:${w.id}"] .item-menu').click(); await wait(300);`), read('menu', menu), shot('10-row-menu'), pick('Kill session'), evaluate(`document.querySelector('dialog[open] .btn.danger').click(); await wait(2500);`), read('side', side));
    expect(`ended from its menu, ${w.name} is gone; there is nothing to archive`, !seen.side?.sessions.some((r) => r.name === w.name) && !seen.menu.some((x) => /Archive/.test(x)), [seen.menu, seen.side]);
  }
  expect('nothing is left of them', !(await started()).length && !(await call('GET', '/sessions')).length, await started());
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed');
process.exit(failures.length ? 1 : 0);
