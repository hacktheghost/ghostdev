#!/usr/bin/env node
// Looks at work going from one agent to another: a review by a second agent beside the work,
// its text sent back, a usage limit that offers another agent, the model of a running session,
// and the model picker. Run it inside a throwaway stack:
//
//   scripts/ui-stack.sh --fake-clis --fake-agent --demo --open -- node scripts/ui-interop-check.mjs [--out PREFIX]
//
// No agent CLI of the machine is found or run: `claude` and `codex` are the test suite's
// stand-ins (server/test/helpers/fake-clis.js), one with hooks and a transcript, the other with
// a rollout file, so the two sides report the way the real ones do.
//
// Screenshots at 1440 and 390 px: PREFIX-<name>-W.png for review-dialog, reviewing, review, review-changed,
// sent, limit, fallback-dialog, continued, model, new-workspace, agents. Every expectation that fails
// stops the run (exit 2).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !entry || !work) {
  console.error('ui-interop-check: run it through scripts/ui-stack.sh --fake-clis --fake-agent --demo --open -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '/tmp/ghostdev-interop';
const { writeFakeClis } = createRequire(import.meta.url)('../server/test/helpers/fake-clis.js');
writeFakeClis(join(work, 'bin'), {
  claudeReply: 'I added `farewell()` next to `greet()` and exported both. The tests pass.',
  codexReply: '**One problem.** `farewell()` in `farewell.js` returns nothing when the name is empty.\n\n1. Return `Goodbye!` in that case.\n2. Add a test for it.\n\nEverything else looks right.',
});

const api = async (method, path, body) => {
  const ask = () => fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body ? JSON.stringify(body) : undefined });
  const res = await ask().catch(() => ask());
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};
const until = async (what, fn, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const demo = (await api('GET', '/projects')).find((p) => p.name === 'demo') || await api('POST', '/projects/add', { path: 'demo' });

async function workspace(name, prompt, settled) {
  const { id } = await api('POST', '/workspaces/create', { kind: 'worktree', projectId: demo.id, name, branch: name, agent: 'claude', prompt });
  const ws = await until(name, async () => (await api('GET', '/workspaces')).find((w) => w.id === id && w.status === 'ready' && w.sessions.length));
  const session = await until(`${name}: ${settled}`, async () => (await api('GET', '/sessions')).find((s) => s.name === ws.sessions[0] && (settled === 'limit' ? s.limit : s.attention === 'finished')));
  return { id, path: ws.path, session: session.name };
}

const poll = (cond, what) => `new Promise((resolve, reject) => { const end = Date.now() + 20000; const tick = async () => { let ok = false; try { ok = await (${cond}); } catch (e) { /* not there yet */ } if (ok) resolve(${JSON.stringify(what)} + ': ok'); else if (Date.now() > end) reject(new Error('never: ' + ${JSON.stringify(what)})); else setTimeout(tick, 100); }; tick(); })`;
const open = (ws) => `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(ws.id)}); m.openSession(${JSON.stringify(ws.session)}); return 'opened'; })`;
const command = (id) => `import('/js/app/commands.js').then((m) => { const c = m.COMMANDS.find((x) => x.id === ${JSON.stringify(id)}); if (!c || (c.when && !c.when())) throw new Error('no command ' + ${JSON.stringify(id)}); c.run(); return c.id; })`;
const pick = (agent) => `(() => { const input = document.querySelector('#handoff input[value="${agent}"]'); if (!input) throw new Error('not offered: ${agent}'); input.click(); return 'chosen: ' + input.value; })()`;
const reviewerEdits = (ws, file) => `fetch('/api/handoff/list?ws=${ws.id}', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.json()).then(([r]) => fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ s: r.to.s, text: 'edit:${file}', enter: true }) })).then((r) => r.status)`;
const strip = (kind) => `.ag-strip.is-${kind}:not([hidden])`;
const inView = (sel) => `(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1; })()`;
const noOverflow = poll('document.documentElement.scrollWidth <= innerWidth', 'nothing wider than the screen');

let failed = 0;
for (const width of ['1440', '390']) {
  const work1 = await workspace(`farewell-${width}`, 'Add a farewell function and export it', 'finished');
  writeFileSync(join(work1.path, 'farewell.js'), 'export const farewell = (name) => name && `Goodbye, ${name}!`;\n');
  appendFileSync(join(work1.path, 'greet.js'), "export { farewell } from './farewell.js';\n");
  const work2 = await workspace(`parser-${width}`, 'Rewrite the parser fail:limit', 'limit');
  const typed = `fetch('/api/sessions/peek?s=${work1.session}', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.text()).then((x) => /reviewed your work/.test(x))`;
  console.error(`\n== ${width} ==`);
  const status = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--timeout', '170000', '--width', width,
    '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404',
    '--wait', '#ghost-fab',
    // 1. Codex reviews what Claude Code did.
    '--eval', open(work1),
    '--sleep', '900',
    '--eval', command('agent.review'),
    '--wait', '#handoff textarea',
    '--eval', poll(`document.querySelector('#handoff input:checked').value === 'codex'`, 'another agent is suggested for the review'),
    '--eval', poll(`document.querySelector('#ag-permission').value === 'readonly' && /without editing/.test(document.querySelector('#ag-rule').textContent)`, 'the reviewer starts read-only'),
    '--eval', poll(`/farewell/.test(document.querySelector('#ag-text').value) && /do not change/.test(document.querySelector('#ag-text').value)`, 'the brief has the task and says to change nothing'),
    '--eval', poll(inView('#handoff'), 'the dialog fits'),
    '--sleep', '300', '--shot', `${out}-review-dialog`,
    '--click', '#handoff button[type=submit]',
    '--wait', '.ag-strip:not([hidden])',
    '--shot', `${out}-reviewing`,
    '--wait', strip('ready'),
    '--eval', poll(inView(strip('ready')), 'the notice is on screen'),
    '--sleep', '4500', '--shot', `${out}-ready`,
    '--click', `${strip('ready')} .btn`,
    '--wait', '#ag-review .ag-said',
    '--eval', poll(`/One problem/.test(document.querySelector('.ag-side.is-review').textContent) && /farewell\\(\\)/.test(document.querySelectorAll('.ag-side')[1].textContent) && document.querySelectorAll('.ag-files li').length === 2`, 'the review is beside the work and its files'),
    '--eval', poll(`!document.querySelector('.ag-changed')`, 'nothing changed during the review, and nothing is said'),
    '--eval', poll(inView('#ag-review'), 'the review fits'),
    '--sleep', '300', '--shot', `${out}-review`,
    // Asked again in its terminal, the reviewer edits a file that was already changed.
    '--eval', reviewerEdits(work1, 'greet.js'),
    '--wait', '.ag-changed',
    '--eval', poll(`/Files changed during the review \\(1\\)\\s*greet\\.js/.test(document.querySelector('.ag-changed').innerText)`, 'the file it changed is listed'),
    '--sleep', '300', '--shot', `${out}-review-changed`,
    // 2. Sent back to the one who did the work.
    '--click', '#ag-review .btn.primary',
    '--eval', poll(typed, 'the review reached the first agent'),
    '--eval', poll(`document.querySelector('#ag-review .btn.primary').hidden`, 'it cannot be sent twice'),
    '--sleep', '300', '--shot', `${out}-sent`,
    '--key', 'Escape',
    // 3. The model of a session at its prompt.
    '--eval', poll(`import('/js/core/store.js').then((m) => m.session('${work1.session}').state === 'input')`, 'the first agent is idle again'),
    '--eval', command('agent.model'),
    '--wait', '#ag-model-dialog input',
    '--click', '#ag-model-dialog input',
    '--wait', '.combo-item',
    '--shot', `${out}-model`,
    '--key', 'Escape', '--key', 'Escape',
    '--eval', `document.querySelector('#ag-model-dialog')?.close(); 'closed'`,
    // 4. A session at its limit offers another agent, which takes over with the brief.
    '--eval', open(work2),
    '--wait', strip('limit'),
    '--sleep', '600', '--shot', `${out}-limit`,
    '--click', `${strip('limit')} .btn`,
    '--wait', '#handoff textarea',
    '--eval', poll(`document.querySelector('#handoff input:checked').value === 'codex' && !!document.querySelector('.ag-choice.is-out input[value=claude]')`, 'the agent without quota is marked and another one chosen'),
    '--sleep', '300', '--shot', `${out}-fallback-dialog`,
    '--eval', pick('codex'),
    '--click', '#handoff button[type=submit]',
    '--eval', poll(`import('/js/workbench/index.js').then((m) => m.activeSession() !== '${work2.session}') && !document.querySelector('#handoff')`, 'the new agent is in front'),
    '--eval', poll(`import('/js/core/store.js').then((m) => m.allSessions().some((s) => s.workspaceId === '${work2.id}' && s.agent === 'codex' && s.source === 'log' && s.state === 'input'))`, 'it took the task, and its state comes from its log'),
    '--eval', poll(`import('/js/core/store.js').then((m) => m.workspaceState(m.workspace('${work2.id}')) === 'done')`, 'the workspace follows the agent that took over'),
    '--sleep', '900', '--shot', `${out}-continued`,
    '--eval', open(work2),
    '--eval', poll(`!document.querySelector('${strip('limit')}')`, 'the limit is not announced once somebody took over'),
    // 5. The model picker where a workspace is made, and what each agent can do.
    '--eval', command('workspace.new'),
    '--wait', '#new-workspace',
    '--eval', `(() => { const s = [...document.querySelectorAll('#new-workspace select')].find((x) => [...x.options].some((o) => o.value === 'codex')); s.value = 'codex'; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`,
    '--sleep', '500',
    '--eval', `(() => { const box = [...document.querySelectorAll('#new-workspace input[role=combobox]')].find((x) => x.closest('label')?.textContent.startsWith('Model')); box.scrollIntoView({ block: 'center' }); box.focus(); box.click(); return box.id; })()`,
    '--eval', poll(`[...document.querySelectorAll('.combo-item')].some((x) => /GPT/.test(x.textContent))`, 'the models of the chosen agent are listed'),
    '--shot', `${out}-new-workspace`,
    '--eval', `document.querySelector('#new-workspace').close(); 'closed'`,
    '--eval', command('agents.manage'),
    '--wait', '.agent .ag-mark',
    '--eval', `document.querySelector('.agent').scrollIntoView({ block: 'start' }); 'scrolled'`,
    '--eval', noOverflow,
    '--sleep', '300', '--shot', `${out}-agents`,
  ], { stdio: 'inherit' }).status ?? 2;
  failed = Math.max(failed, status);
}
process.exit(failed);
