#!/usr/bin/env node
// Looks at the built-in sign-in in a browser. Run it inside a throwaway stack that has it on:
//
//   scripts/ui-stack.sh --auth --open -- node scripts/ui-auth-check.mjs [--out PREFIX] [--width 1440,390]
//
// It finds the sign-in screen instead of the app, is refused with a wrong password, signs in,
// looks at the settings, lets the session end under the open app (which reloads into the
// sign-in screen, taking its terminals with it), signs in again and signs out. Screenshots, per width W:
//   PREFIX-screen-W.png     the sign-in screen, before anything was typed
//   PREFIX-refused-W.png    after a wrong password
//   PREFIX-app-W.png        the app, signed in
//   PREFIX-settings-W.png   the settings, with who is signed in and the two ways out
//   PREFIX-expired-W.png    the sign-in screen after the session ended, with its notice
//   PREFIX-out-W.png        after "Sign out"
// Exit status: ui-shot's, or 1 when one of the checks of this script fails.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_USER: user, UI_STACK_PASSWORD: password } = process.env;
if (!origin || !user || !password) {
  console.error('ui-auth-check: run it through scripts/ui-stack.sh --auth --open -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-auth');
const failures = [];
const expect = (what, ok) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok' : 'FAILED'}: ${what}`); };

// Without a session the server gives nothing away, with or without the right header.
for (const [method, path] of [['GET', '/sessions'], ['GET', '/workspaces'], ['GET', '/events'], ['POST', '/sessions/send'], ['POST', '/tty/ticket'], ['GET', '/fs/list?path=.']]) {
  const res = await fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  expect(`${method} /api${path} without a session is refused (${res.status})`, res.status === 401);
  await res.arrayBuffer();
}

const SCREEN = 'dialog.login[open] #login-user';
// The app, wired, and no sign-in screen over it (an ended session leaves the old page ready).
const READY = 'html[data-ready="true"]:not(:has(dialog.login[open])) #topbar';
// On a phone the settings are behind the "more" menu: open the panel itself.
const OPEN_SETTINGS = "document.querySelector('#settings-pop').showPopover()";
const fill = (id, text) => ['--eval', `document.querySelector('#${id}').value = ''`, '--click', `#${id}`, '--type', text];
const report = `(async () => ({
  ready: document.documentElement.dataset.ready || null,
  screen: !!document.querySelector('dialog.login[open]'),
  focus: document.activeElement && document.activeElement.id,
  title: document.querySelector('#login-title')?.textContent || null,
  notice: document.querySelector('.login-notice:not([hidden])')?.textContent || null,
  error: document.querySelector('#login-error:not([hidden])')?.textContent || null,
  passwordType: document.querySelector('#login-password')?.type || null,
  labelled: [...document.querySelectorAll('dialog.login input')].every((el) => !!document.querySelector('label[for="' + el.id + '"]')?.textContent),
  status: await fetch('api/auth/status').then((r) => r.json()),
  cookieSeenByScripts: /gd_session/.test(document.cookie),
  who: document.querySelector('#auth-who')?.textContent || null
}))()`;

const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', option('--width', '1440,390'), '--timeout', option('--timeout', '120000'),
  // What this run provokes on purpose: refused sign-ins and requests of an ended session.
  '--allow', '401', '--allow', 'auth/log', '--allow', 'ERR_ABORTED|ERR_FAILED|ERR_INCOMPLETE',
  // The stack's terminals are plain tmux, which has no websocket of its own: 501, signed in or not.
  '--allow', 'tty/ticket',
  '--wait', SCREEN, '--eval', report, '--shot', `${out}-screen`,
  ...fill('login-user', user), ...fill('login-password', 'not the password'), '--key', 'Enter',
  '--wait', '#login-error:not([hidden])', '--eval', report, '--shot', `${out}-refused`,
  '--click', '.login-reveal', '--eval', report, '--click', '.login-reveal',
  ...fill('login-password', password), '--key', 'Enter',
  '--wait', READY, '--eval', report, '--shot', `${out}-app`,
  '--eval', OPEN_SETTINGS, '--wait', '#auth-box:not([hidden]) #auth-logout', '--eval', report, '--shot', `${out}-settings`, '--key', 'Escape',
  // The session ends without this page knowing: the next thing it asks the server tells it.
  '--eval', "fetch('api/auth/logout', { method: 'POST', headers: { 'X-Ghostdev': '1' } }).then((r) => r.status)",
  '--eval', "import('./js/core/live.js').then((live) => live.refresh('sessions')).then(() => 'asked')",
  '--wait', 'dialog.login[open] .login-notice:not([hidden])', '--eval', report, '--shot', `${out}-expired`,
  ...fill('login-user', user), ...fill('login-password', password), '--key', 'Enter',
  '--wait', READY, '--eval', report,
  // The settings are long: the button is brought into view, as a person scrolls to it.
  '--eval', OPEN_SETTINGS, '--eval', "document.querySelector('#auth-logout').scrollIntoView({ block: 'center' })", '--sleep', '300', '--click', '#auth-logout',
  '--wait', SCREEN, '--eval', report, '--shot', `${out}-out`,
], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
process.stderr.write(run.stderr || '');
let result = null;
try { result = JSON.parse(run.stdout); } catch (e) { console.log(run.stdout); }
if (result) {
  // Only the reports: the other evaluations are steps.
  const reports = result.evals.filter((v) => v.value && typeof v.value === 'object' && 'screen' in v.value);
  const widths = [...new Set(reports.map((v) => v.width))];
  for (let pass = 0; pass < widths.length; pass++) {
    const [first = {}, refusedAt = {}, revealed = {}, app = {}, settings = {}, expired = {}, again = {}, signedOut = {}] = reports.filter((v) => v.width === widths[pass]).map((v) => v.value);
    for (const one of [first, app, expired, again, signedOut]) one.status = one.status || {};
    const at = `pass ${pass + 1}`;
    expect(`${at}: the sign-in screen stands in for the app, which has not started`, first.screen && first.ready === null && first.status.authenticated === false);
    expect(`${at}: focus starts in the user field and every field has a label`, first.focus === 'login-user' && first.labelled);
    expect(`${at}: a wrong password says only "${refusedAt.error}"`, /Wrong user or password/.test(refusedAt.error || '') && refusedAt.focus === 'login-password' && refusedAt.screen);
    expect(`${at}: "Show" reveals what was typed`, revealed.passwordType === 'text');
    expect(`${at}: signed in, the app runs and scripts cannot see the cookie`, app.ready === 'true' && !app.screen && app.status.authenticated && app.status.user === user && !app.cookieSeenByScripts);
    expect(`${at}: the settings say who is signed in ("${settings.who}")`, new RegExp(user).test(settings.who || ''));
    expect(`${at}: an ended session brings the sign-in back with a notice ("${expired.notice}")`, expired.screen && expired.ready === null && /session ended/.test(expired.notice || '') && expired.status.authenticated === false);
    expect(`${at}: signing in again restores the app`, again.ready === 'true' && again.status.authenticated);
    expect(`${at}: "Sign out" ends at the sign-in screen, with no notice`, signedOut.screen && signedOut.notice === null && signedOut.status.authenticated === false);
  }
  console.log(JSON.stringify({ screenshots: result.screenshots, consoleErrors: result.consoleErrors, failedRequests: result.failedRequests, exceptions: result.exceptions }, null, 1));
}
process.exit(failures.length ? 1 : run.status);
