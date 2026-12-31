#!/usr/bin/env node
// Looks at the model providers, from the key to the bill. Run it inside a throwaway stack, whose
// catalog points at a stand-in provider and whose `claude` is a stand-in that asks it:
//
//   scripts/ui-stack.sh --fake-provider --open --demo -- node scripts/ui-providers-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width: DeepSeek is added from the catalog in three steps (a wrong key first, then a
// working test), picked for a new workspace and for a member of a crew, its meter and billing
// are read, the balance is refreshed and refused, the cap is reached and stops a new session,
// and it is removed with its key. The key must never be in the page nor in an answer.
// Screenshots: PREFIX-<step>-W.png. Exit status 1 when a check or the browser complains.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work, UI_STACK_FILES: files, UI_STACK_PROVIDER: provider, UI_STACK_PROVIDER_KEY: KEY } = process.env;
if (!origin || !provider) { console.error('ui-providers-check: run it through scripts/ui-stack.sh --fake-provider --open --demo -- ...'); process.exit(2); }
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-providers');
const failures = [];
const expect = (what, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : ': ' + JSON.stringify(got).slice(0, 600)}`); if (!ok) failures.push(what); };

const answers = [];
const call = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  answers.push(text);
  return { status: res.status, json: JSON.parse(text) };
};
const api = async (...a) => { const r = await call(...a); if (r.status >= 300) throw new Error(`${a[0]} ${a[1]}: ${r.status} ${JSON.stringify(r.json)}`); return r.json; };
const standin = (state) => fetch(`${provider}/standin`, { method: 'POST', body: JSON.stringify(state) });
const until = async (what, fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 200)); } failures.push(what); console.log('FAIL', what); return null; };
const usage = (n) => ({ input_tokens: 1000 * n, cache_read_input_tokens: 4000 * n, cache_creation_input_tokens: 0, output_tokens: 200 * n });

const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.innerText || '').replace(/\\s+/g, ' ').trim()`;
const say = (name, js) => ['--eval', `(async () => ({ step: ${JSON.stringify(name)}, value: await (${js}) }))()`];
const fits = (name, sel) => say('fits ' + name, `(() => { const root = document.querySelector(${JSON.stringify(sel)}); const wide = [...root.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.right > innerWidth + 1 || b.left < -1); }).map((e) => e.className || e.tagName); return { page: document.documentElement.scrollWidth <= innerWidth, wide: wide.slice(0, 5) }; })()`);
const shot = (name) => ['--sleep', '350', '--shot', `${out}-${name}`];
const settings = ['--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-providers', '--wait', '#pv-add', '--sleep', '300'];
const fill = (sel, value) => ['--eval', `(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ''; e.focus(); })()`, '--type', value];
const scroll = (sel) => ['--eval', `document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'start' })`];

function browse(width, steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '110000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404', '--allow', '409', ...steps], { encoding: 'utf8', maxBuffer: 32e6 });
  const said = {};
  const walk = (node) => { if (!node || typeof node !== 'object') return; if (typeof node.step === 'string' && 'value' in node) said[node.step] = node.value; else Object.values(node).forEach(walk); };
  try { walk(JSON.parse(run.stdout)); } catch { /* told below */ }
  if (run.status) { console.log(run.stdout.slice(-3000)); console.error(run.stderr.slice(-2000)); }
  expect(`${width}: the browser has nothing to complain about`, run.status === 0);
  for (const [name, v] of Object.entries(said)) if (name.startsWith('fits ')) expect(`${width}: ${name.slice(5)} fits the screen`, v.page && !v.wide.length, v);
  return said;
}

const projects = await api('GET', '/projects');
const demo = (projects.projects || projects)[0] || await api('POST', '/projects/add', { path: join(files, 'demo') });

for (const width of option('--width', '1440,390').split(',')) {
  const phone = Number(width) <= 480;
  await standin({ mode: ['badKey', 'ok'], balanceMode: 'ok', usage: usage(1) });

  // ---- added in three steps ----
  const added = browse(width, [...settings, ...shot('empty'),
    '--click', '#pv-add', '--wait', '.pv-offer[data-preset="deepseek"]', ...fits('the catalog', '#pv-add-dialog'), ...shot('add1'),
    '--click', '.pv-offer[data-preset="deepseek"]', '--wait', '#pv-key', ...fits('the key', '#pv-add-dialog'),
    ...say('key field', `document.querySelector('#pv-key').type`), ...shot('add2'),
    ...fill('#pv-key', KEY), '--click', '#pv-next', '--wait', '#pv-test',
    '--click', '#pv-test', '--wait', '.pv-result.is-bad', ...say('wrong key', text('.pv-result')), ...shot('wrongkey'),
    ...say('ready too soon', `!document.querySelector('.pv-ready').hidden`),
    ...fill('#pv-key-again', KEY), '--click', '#pv-again', '--wait', '.pv-result.is-ok', ...say('tested', text('.pv-result')), ...fits('the test', '#pv-add-dialog'), ...shot('add3'),
    '--click', '#pv-done', '--wait', '.pv-card[data-provider="deepseek"]', '--sleep', '500', ...say('card', text('.pv-card')), ...fits('the list', '#pv-list'), ...shot('card'),
    ...say('key in page', `document.documentElement.outerHTML.includes(${JSON.stringify(KEY)}) || [...document.querySelectorAll('input')].some((i) => i.value.includes(${JSON.stringify(KEY)}))`)]);
  expect(`${width}: the key is typed into a password field`, added['key field'] === 'password', added);
  expect(`${width}: a wrong key is said as one`, /key/i.test(added['wrong key'] || ''), added['wrong key']);
  expect(`${width}: it does not say ready while the key is refused`, added['ready too soon'] === false);
  expect(`${width}: the test shows the answer, the time and the cost`, /OK/.test(added.tested) && /\d (ms|s)\b/.test(added.tested) && /\$0\.0/.test(added.tested), added.tested);
  expect(`${width}: the card names the model, the CLI and the end of the key`, /Claude Code/.test(added.card) && /cdef/.test(added.card), added.card);
  expect(`${width}: the key is nowhere in the page`, added['key in page'] === false);

  // ---- picked for a workspace and a crew member ----
  const opened = (await api('GET', '/agents')).find((a) => a.id === 'deepseek');
  expect(`${width}: it is an agent that can be picked`, opened?.available === true && opened.provider === 'deepseek', opened);
  await api('POST', '/providers/save', { id: 'deepseek', peak: null, caps: { day: 2, month: 20 }, lowBalance: 5 });
  const crew = await api('POST', '/crews/create', { name: `Bulk ${width}`, projects: 'all', members: [{ name: 'Lead', role: 'lead', agent: 'claude', lead: true }, { name: 'Hands', role: 'worker', agent: 'deepseek' }] });
  const picked = browse(width, ['--wait', '#topbar', '--sleep', '800',
    '--eval', `import('/js/workspaces/new-dialog.js').then((m) => (m.openNewWorkspace || m.openNewDialog || Object.values(m).find((f) => typeof f === 'function'))({ projectId: ${JSON.stringify(demo.id)} })).then(() => 1)`,
    '--sleep', '700', ...say('agents offered', `[...document.querySelectorAll('dialog[open] select option, dialog[open] [role=option], dialog[open] [role=radio], dialog[open] button')].map((e) => e.textContent.trim()).filter((x) => /DeepSeek/.test(x))`),
    '--eval', `(() => { const d = document.querySelector('dialog[open]'); const s = [...d.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'deepseek')); if (s) { s.value = 'deepseek'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'select'; } const b = [...d.querySelectorAll('button, [role=radio], label')].find((x) => /DeepSeek/.test(x.textContent)); b?.click(); return b ? 'button' : 'none'; })()`,
    '--wait', 'dialog[open] .ag-provider-note', '--sleep', '500', ...scroll('dialog[open] .ag-provider-note'),
    '--eval', `(() => { const p = document.querySelector('#nw-permission'); p.value = 'auto'; p.dispatchEvent(new Event('change', { bubbles: true })); })()`, ...say('mode', text('dialog[open] .pv-mode')),
    ...say('note', text('dialog[open] .ag-provider-note')), ...fits('the new workspace', 'dialog[open]'), ...shot('pick'),
    '--eval', `document.querySelector('dialog[open]').close()`,
    '--eval', `import('/js/orch/crews/editor.js').then((m) => m.openCrewEditor(${JSON.stringify(crew.id)})).then(() => 1)`, '--wait', '.cr-editor .ag-provider-note', '--sleep', '500',
    ...say('member', `[...document.querySelectorAll('.cr-editor select[data-field$="agent"]')].map((s) => s.value)`), ...scroll('.cr-editor .ag-provider-note'), ...fits('the crew', '.cr-editor'), ...shot('crew')]);
  expect(`${width}: a new workspace offers DeepSeek, and says who is paid`, picked['agents offered']?.length > 0 && /DeepSeek/.test(picked.note), picked);
  expect(`${width}: where the mode is chosen, it says that auto mode needs a Claude model`, /Claude model/.test(picked.mode || ''), picked.mode);
  expect(`${width}: a member of a crew is DeepSeek`, picked.member?.includes('deepseek'), picked.member);

  const ws = await api('POST', '/workspaces/create', { projectId: demo.id, name: `cheap ${width}`, agent: 'deepseek', prompt: 'hello' });
  await until('the session was counted', async () => (await api('GET', '/providers/spend?id=deepseek')).today.sessions.some((s) => s.id !== 'test'));

  // ---- a notice stops its CLI ----
  const held = await api('POST', '/workspaces/create', { projectId: demo.id, name: `held ${width}`, agent: 'deepseek', permission: 'auto', prompt: 'notice-billing' });
  const heldSession = async () => (await api('GET', '/sessions')).find((s) => s.workspaceId === held.id && s.notice);
  await until('the notice was seen', heldSession);
  const { name } = await heldSession();
  const waits = browse(width, ['--wait', '#topbar', '--sleep', '1200', ...say('row', `import('/js/sessions/labels.js').then((m) => m.sessionTooltip(${JSON.stringify(name)}))`),
    '--eval', `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(held.id)}); m.openSession(${JSON.stringify(name)}); return 1; })`, '--sleep', '1200', ...shot('notice-terminal'),
    '--eval', `document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', key: 'c', altKey: true, bubbles: true }))`, '--sleep', '1500',
    ...say('chat', text('.cv-banner.is-notice')), ...fits('the notice', '.cv'), ...shot('notice-chat')]);
  expect(`${width}: a session at a notice says so, with its words`, /notice/.test(waits.row) && /changing auto mode/.test(waits.row), waits.row);
  expect(`${width}: the chat shows the notice and the way to the terminal`, /billed as before/.test(waits.chat) && /terminal/i.test(waits.chat), waits.chat);
  await api('POST', '/sessions/send', { s: name, enter: true });
  await until('the turn went on', async () => (await api('GET', '/sessions')).some((s) => s.name === name && !s.notice && s.state === 'input'));

  // ---- the meter and the billing ----
  const meter = phone ? { button: '#more-limits', body: '#limits-body', pop: '#limits-pop' } : { button: '#usage-provider', body: '#usage-provider-body', pop: '#usage-provider-pop' };
  // On a phone the limits are in the More menu until one is reached.
  const openMeter = [...(phone ? ['--click', '#more-button'] : []), '--click', meter.button];
  const billed = browse(width, ['--wait', phone ? '#topbar' : meter.button, '--sleep', '1200', ...say('meter', `document.querySelector('${meter.button}')?.getAttribute('aria-label') || ''`), ...shot('bar'),
    ...openMeter, '--wait', `${meter.body} .pv-open`, ...say('panel', text(meter.body)), ...fits('the meter', meter.pop), ...shot('meter'),
    '--click', `${meter.body} .pv-open`, '--wait', '#pv-billing .pv-hero', ...say('billing', text('#pv-billing')), ...fits('the billing', '#pv-billing'), ...shot('billing'),
    ...say('bars', `[...document.querySelectorAll('#pv-billing .pv-day')].length`),
    ...scroll('.pv-tables'), ...shot('tables'),
    ...say('csv', `fetch(document.querySelector('#pv-export').href, { headers: { 'X-Ghostdev': '1' } }).then((r) => r.text())`),
    '--click', '#pv-billing [data-period="month"]', ...say('month', `document.querySelector('#pv-billing [data-period="month"]').getAttribute('aria-pressed')`)]);
  await standin({ balanceMode: 'forbidden' });
  Object.assign(billed, browse(width, ['--wait', '#topbar', '--sleep', '1200', ...openMeter, '--click', `${meter.body} .pv-open`, '--wait', '#pv-refresh',
    '--click', '#pv-refresh', '--wait', '#pv-billing .pv-balance .note', ...say('denied', text('#pv-billing .pv-balance')), ...scroll('.pv-balance'), ...shot('denied')]));
  expect(`${width}: the meter tells the balance and today's spending`, /12\.34/.test(phone ? billed.panel : billed.meter) && /\$/.test(billed.panel), [billed.meter, billed.panel]);
  expect(`${width}: the billing splits the balance and says who counted`, /10\.34/.test(billed.billing) && /2\.00/.test(billed.billing) && /ghostdev/.test(billed.billing), billed.billing);
  expect(`${width}: thirty days in the chart`, billed.bars === 30, billed.bars);
  expect(`${width}: the table goes out as CSV`, /deepseek-flash/.test(billed.csv || '') && !billed.csv.includes(KEY), billed.csv);
  expect(`${width}: a key that may not read the balance is said, with the last number and its age`, /12\.34/.test(billed.denied) && billed.month === 'true', billed.denied);

  // ---- the cap ----
  await standin({ mode: 'ok', balanceMode: 'ok', usage: usage(4000) });
  await api('POST', '/providers/test', { id: 'deepseek' });
  const refused = await call('POST', '/workspaces/create', { projectId: demo.id, name: `late ${width}`, agent: 'deepseek', prompt: 'hello' });
  expect(`${width}: at the cap no new session starts, with the reason`, refused.status === 409 && refused.json.code === 'provider.capDay', refused);
  const capped = browse(width, [...settings, '--wait', '.pv-card', ...say('card', text('.pv-card')), ...shot('capped'),
    '--click', '.pv-card .iconbtn', '--wait', '#pv-edit-dialog', ...fits('the form', '#pv-edit-dialog'), ...shot('edit'),
    '--eval', `document.querySelectorAll('#pv-edit-dialog details').forEach((d) => { d.open = true; })`, ...fits('the form, opened', '#pv-edit-dialog'), ...scroll('#pv-edit-dialog .pv-more'), ...shot('edit-models'),
    '--click', '#pe-remove', '--sleep', '400', ...say('asked', `[...document.querySelectorAll('dialog[open]')].at(-1).innerText`), ...shot('remove')]);
  expect(`${width}: the card says that the cap is reached`, /cap/i.test(capped.card), capped.card);
  expect(`${width}: removing asks first`, /key/i.test(capped.asked || ''), capped.asked);

  // ---- removed, with its key ----
  await api('POST', '/crews/delete', { id: crew.id });
  for (const w of [ws, held]) await api('POST', '/workspaces/delete', { id: w.id, force: true }).catch(() => {});
  for (const s of await api('GET', '/sessions')) await api('POST', '/sessions/kill', { s: s.name });
  const gone = browse(width, [...settings, '--wait', '.pv-card', '--click', '.pv-card .iconbtn', '--wait', '#pv-edit-dialog', '--click', '#pe-remove', '--sleep', '400',
    '--eval', `[...document.querySelectorAll('dialog[open]')].at(-1).querySelector('.btn.danger').click()`, '--wait', '#pv-none', ...say('left', `document.querySelectorAll('.pv-card').length`), ...shot('removed')]);
  expect(`${width}: removed from the list`, gone.left === 0, gone);
  expect(`${width}: the file of the key is gone`, !existsSync(join(work, 'state', 'secrets', 'provider-deepseek.json')));
  await until('the agent is gone', async () => !(await api('GET', '/agents')).some((a) => a.id === 'deepseek'));
}
expect('no answer of the server ever held the key', !answers.some((t) => t.includes(KEY)));
console.log(failures.length ? `${failures.length} failed` : `clean; screenshots ${out}-NAME-W.png`);
process.exit(failures.length ? 1 : 0);
