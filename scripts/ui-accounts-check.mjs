#!/usr/bin/env node
// Looks at the accounts of the AI services and at the limits view. Run it inside a throwaway
// stack, whose stand-in CLIs play the sign-ins (no real account is touched):
//
//   scripts/ui-stack.sh --fake-clis --fake-usage --open --demo -- node scripts/ui-accounts-check.mjs [--out PREFIX] [--width 1440,390]
//
// Per width it walks: the first-run offer, the accounts dialog, a sign-in from the button to
// "signed in" (the address offered must be the one the program printed, and only that), a
// device code, a second account, an API key (which must not come back in the page or in any
// answer), the meters with one model's limit reached, their panels, Qwen's weekly limit as its
// /usage screen shows it, and, when that model is about
// to be started, the warning and the mark in the list of models.
// Screenshots: PREFIX-<step>-W.png. Exit status 1 when a check or the browser complains.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !work) {
  console.error('ui-accounts-check: run it through scripts/ui-stack.sh --fake-clis --fake-usage --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-accounts');
const widths = option('--width', '1440,390').split(',');
const KEY = 'sk-ant-stand-in-0123456789-tail';

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };

// Steps of the page. `post` is what a person does in the terminal: this stack has no ttyd.
const post = (path, body) => `fetch('/api${path}', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify(body)}) }).then((r) => r.status)`;
// Answers the sign-in that is open; a second one of the same agent has a name of its own.
const answer = (id, line) => `fetch('/api/accounts').then((r) => r.json()).then((j) => fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ s: j.agents.find((a) => a.id === '${id}').flow, text: '${line}', enter: true }) })).then((r) => r.status)`;
const settings = ['--click', '#settings-button || #more-button', '--click-if', '#more-settings', '--click', '#settings-tab-agents', '--click', '#set-accounts'];
const card = (id) => `.acc-card[data-agent="${id}"]`;
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.innerText || '').replace(/\\s+/g, ' ').trim()`;
// Nothing may stick out of a phone's screen.
const overflow = (sel) => `(() => { const box = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [box.left >= 0, box.right <= innerWidth, document.documentElement.scrollWidth <= innerWidth, [...document.querySelectorAll(${JSON.stringify(sel + ' *')})].every((e) => { const b = e.getBoundingClientRect(); return !b.width || b.right <= innerWidth + 1; })].join() })()`;

for (const width of widths) {
  // Each width starts from the same place: nobody signed in to claude or codex, one account.
  for (const s of await api('GET', '/sessions')) await api('POST', '/sessions/kill', { s: s.name });
  for (const w of await api('GET', '/workspaces')) await api('POST', '/workspaces/delete', { id: w.id }).catch(() => {});
  rmSync(join(work, 'home', '.claude', 'in'), { force: true });
  rmSync(join(work, 'home', '.codex', 'in'), { force: true });
  for (const a of (await api('GET', '/accounts')).agents) {
    for (const x of a.accounts) {
      if (x.id === 'api-key') await api('POST', '/accounts/key/delete', { id: a.id });
      else if (x.id !== 'default') await api('POST', '/accounts/remove', { id: a.id, account: x.id });
    }
  }
  await api('GET', '/accounts?refresh=1');
  await api('GET', '/usage'); // the meters of agy and codex are read when somebody looks

  const phone = Number(width) <= 480;
  // A phone has one button for the limits of every service.
  const claude = phone ? { button: '#limits-button', pop: '#limits-pop', body: '#limits-body' } : { button: '#usage', pop: '#usage-pop', body: '#usage-body' };
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '120000', '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404',
    // ---- limits ----
    '--wait', '#topbar', '--wait', `${claude.button}.is-reached`, '--sleep', '2500',
    '--eval', `'meter ' + document.querySelector('${claude.button}').getAttribute('aria-label')`,
    ...(phone ? [] : ['--wait', '#usage-codex']),
    '--shot', `${out}-bar`,
    '--click', claude.button, '--wait', `${claude.body} .limit.reached`, '--sleep', '300',
    '--eval', `'panel ' + ${text(claude.body)}`,
    '--eval', `'fits ' + ${overflow(claude.pop)}`,
    '--shot', `${out}-limits`,
    '--key', 'Escape',
    ...(phone ? [] : ['--click', '#usage-antigravity', '--wait', '#usage-antigravity-body .limit', '--sleep', '200', '--shot', `${out}-limits-agy`, '--key', 'Escape',
      '--click', '#usage-codex', '--wait', '#usage-codex-body .limit', '--sleep', '200', '--shot', `${out}-limits-codex`, '--key', 'Escape',
      '--wait', '#usage-qwen .usage-part.mid',
      '--eval', `'qwenmeter ' + document.querySelector('#usage-qwen').getAttribute('aria-label')`,
      '--click', '#usage-qwen', '--wait', '#usage-qwen-body [data-limit="qwen:plan"]', '--sleep', '200',
      '--eval', `'qwen ' + ${text('#usage-qwen-body')}`,
      '--eval', `'qwenlink ' + document.querySelector('#usage-qwen-body a').href + ' ' + document.querySelector('#usage-qwen-body a').rel`,
      '--eval', `'fits ' + ${overflow('#usage-qwen-pop')}`,
      '--shot', `${out}-limits-qwen`, '--key', 'Escape']),
    // ---- the accounts dialog and a sign-in with a pasted code ----
    ...settings, '--wait', card('claude'), '--sleep', '400',
    '--eval', `'before ' + ${text(card('claude'))}`,
    '--eval', `'fits ' + ${overflow('#accounts-dialog')}`,
    '--shot', `${out}-dialog`,
    '--click', `${card('claude')} [data-act="signin"]`, '--wait', '#acc-signin-dialog', '--sleep', '200', '--shot', `${out}-confirm`,
    '--click', '#acc-signin-ok', '--wait', '#acc-open', '--sleep', '300',
    '--eval', `'link ' + document.querySelector('#acc-open').href + ' ' + document.querySelector('#acc-open').rel`,
    '--eval', `'fits ' + ${overflow('#acc-flow')}`,
    '--shot', `${out}-signin`,
    '--eval', answer('claude', 'any-code'),
    '--wait', '.acc-end.ok', '--sleep', '200', '--shot', `${out}-signedin`,
    '--click', '.acc-flow-head .iconbtn:last-child',
    // ---- a device code ----
    ...settings, '--wait', `${card('claude')} [data-act="signout"]`,
    '--eval', `'after ' + ${text(card('claude'))}`,
    '--click', `${card('codex')} [data-act="signin"]`, '--wait', '#acc-signin-dialog',
    '--eval', `(document.querySelector('#acc-signin-dialog input[value="remote"]').click(), 'mode remote')`,
    '--sleep', '200', '--shot', `${out}-confirm-codex`,
    '--click', '#acc-signin-ok', '--wait', '#acc-code',
    '--eval', `'code ' + document.querySelector('#acc-code').textContent + ' ' + document.querySelector('#acc-open').href`,
    '--shot', `${out}-code`,
    '--eval', answer('codex', ''), '--wait', '.acc-end.ok',
    '--click', '.acc-flow-head .iconbtn:last-child',
    // ---- a second account and an API key ----
    '--eval', post('/accounts/add', { id: 'claude', name: 'Work' }),
    ...settings, '--wait', `${card('claude')} .acc-account:nth-child(2)`,
    '--eval', `(document.querySelector('${card('claude')} .acc-key').open = true, document.querySelector('${card('claude')} .acc-key input').focus(), 'form open')`,
    '--sleep', '200', '--shot', `${out}-key`,
    '--type', KEY, '--click', `${card('claude')} .acc-key-form button`, '--wait', `${card('claude')} [data-account="api-key"]`, '--sleep', '300',
    '--eval', `'key ' + ${text(`${card('claude')} [data-account="api-key"]`)} + (document.documentElement.outerHTML.includes('stand-in-0123') ? ' LEAKED' : ' hidden')`,
    '--eval', `'fits ' + ${overflow('#accounts-dialog')}`,
    '--shot', `${out}-several`,
    // The limits of the subscription do not concern the key: back to the first account.
    '--eval', `document.querySelector('${card('claude')} [data-account="default"] input').click()`, '--wait', `${card('claude')} [data-account="default"] input:checked`, '--sleep', '800',
    '--eval', `(document.querySelector('#accounts-dialog').close(), 'closed')`,
    // ---- starting the model that is out ----
    '--eval', `import('/js/workspaces/new-dialog.js').then((m) => { m.openNewWorkspace(); return 'new workspace'; })`,
    '--wait', '#nw-model',
    '--eval', `(() => { const a = document.querySelector('#nw-agent') || [...document.querySelectorAll('dialog[open] select')].find((s) => [...s.options].some((o) => o.value === 'claude')); a.value = 'claude'; a.dispatchEvent(new Event('change')); const m = document.querySelector('#nw-model'); m.value = 'fable'; m.dispatchEvent(new Event('input')); m.dispatchEvent(new Event('blur')); /* the list of models closes, as when the field is left */ m.scrollIntoView({ block: 'center' }); return 'model fable'; })()`,
    '--wait', '#nw-limit', '--sleep', '200',
    '--eval', `'warning ' + ${text('#nw-limit')}`,
    '--shot', `${out}-launch`,
    // The list of models says it too, with the reset, and marks no other family.
    '--click', '#nw-model', '--wait', '.combo-item.is-out', '--sleep', '200',
    '--eval', `'out ' + [...document.querySelectorAll('.combo-item.is-out')].map((x) => x.innerText.replace(/\\s+/g, ' ')).join(' | ')`,
    '--shot', `${out}-picker`,
    '--key', 'Escape',
    '--click', '#nw-limit .btn', '--sleep', '200',
    '--eval', `'picked ' + document.querySelector('#nw-model').value + ' ' + document.querySelector('#nw-limit').hidden`,
  ], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

  let report;
  try { report = JSON.parse(run.stdout); } catch (e) { problems.push(`${width}: ui-shot printed no report`); process.stdout.write(run.stdout || ''); continue; }
  console.log(JSON.stringify({ width, ...report, evals: (report.evals || []).map((e) => e.value) }, null, 2));
  if (run.status) problems.push(`${width}: ui-shot exit status ${run.status}`);
  const said = (prefix) => (report.evals || []).map((e) => String(e.value)).filter((v) => v.startsWith(prefix + ' ')).map((v) => v.slice(prefix.length + 1));
  const has = (prefix, re) => check(said(prefix).length && said(prefix).every((v) => re.test(v)), `${width}: ${prefix}: ${said(prefix).join(' | ') || 'nothing'} is not ${re}`);
  has('meter', /Fable limit: Reached/);
  has('panel', /Fable limit Reached.*5-hour limit 88%.*Weekly limit 41%/);
  if (!phone) {
    has('qwenmeter', /Weekly limit: 75%/);
    has('qwen', /Weekly limit 75% Resets in 6 ?d.*updated.*Requests today 14 .*Tokens today .*counted here.*Reported by Qwen Code/);
    has('qwenlink', /^https:\/\/chat\.qwen\.ai\/ noopener noreferrer$/);
  }
  has('fits', /^true,true,true,true$/);
  has('before', /Not signed in/);
  has('link', /^https:\/\/claude\.ai\/oauth\/authorize\?code=true&client_id=stand-in&response_type=code&redirect_uri=https%3A%2F%2Fplatform\.claude\.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile\+user%3Ainference&state=stand-in-state noopener noreferrer$/);
  has('after', /Signed in.*ada@example\.com.*max/);
  has('code', /^GH0S-TDEV1 https:\/\/auth\.openai\.com\/codex\/device$/);
  has('key', /ending in tail.* hidden$/);
  has('warning', /The limit for Fable is reached.*opus sonnet haiku/);
  has('out', /^Fable \(latest\)[^|]*limit reached · Resets on [^|]+ \| Fable 5\.2[^|]*limit reached · Resets on [^|]+$/);
  has('picked', /^opus true$/);
  const answers = await Promise.all(['/accounts', '/sessions', '/usage', '/agents'].map((p) => fetch(`${origin}/api${p}`, { headers: { connection: 'close' } }).then((r) => r.text())));
  check(!answers.some((a) => a.includes(KEY)), `${width}: the API key came back in an answer`);
}
console.log(JSON.stringify({ checks: problems.length ? problems : 'all passed' }, null, 2));
process.exit(problems.length ? 1 : 0);
