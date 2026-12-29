#!/usr/bin/env node
// Looks at Ghost, the assistant: the floating mascot, every pose of it, the panel, a typed
// message answered in the panel, voice, and that no motion is left when none is wanted. Run it
// inside a throwaway stack:
//
//   scripts/ui-stack.sh --fake-clis --fake-agent --open --demo -- node scripts/ui-assistant-check.mjs [--out PREFIX]
//
// No agent CLI of the machine is found or run: the stack's stand-in `claude` is replaced by
// the test suite's stand-in agent (server/test/fake-agent.js), which reports through hooks
// and keeps a transcript as Claude Code does, so the panel has a conversation to show. Ghost
// is told to use it before it is opened.
//
// Headless Chromium has no microphone and no speech service, so the page's recognizer is
// replaced by a stand-in that "hears" a fixed sentence: what is checked is ghostdev's side,
// not a browser's recognition. "Offline" is forced in the page (the server cannot be taken
// away from under the browser here).
//
// Screenshots, at 1440 and 390 px: PREFIX-<pose>-W.png for idle, needs-you, thinking,
// speaking, listening, error, offline, asleep; PREFIX-panel-intro, -panel-waiting, -settings,
// -reply, -undo, -hold, -confirm, -closed, -reduced. Every expectation that fails stops the run (exit 2).
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !entry || !work) {
  console.error('ui-assistant-check: run it through scripts/ui-stack.sh --fake-clis --fake-agent --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '/tmp/ghostdev-assistant';
const REPLY = 'Two things need you: **api** waits for your approval to run `npm test`, and **web** has a question about the header. Everything else is quiet.';
const HEARD = 'start a task in demo and fix the failing test';

const api = async (method, path, body) => {
  const ask = () => fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json', Connection: 'close' }, body: body ? JSON.stringify(body) : undefined,
  });
  // A connection kept from minutes ago may have been closed by the server meanwhile: once more.
  const res = await ask().catch(() => ask());
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// The stand-in for Claude Code: hooks, a status line and a transcript, no model behind it.
const claude = join(work, 'bin', 'claude');
writeFileSync(claude, `#!/bin/sh
case "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac
settings=""; resume=""
while [ $# -gt 0 ]; do
  case "$1" in --settings) settings="$2"; shift;; --resume|--continue) resume=1;; esac
  shift
done
export GHOSTDEV_FAKE_TRANSCRIPT=1 GHOSTDEV_FAKE_REPLY='${REPLY}'
exec '${process.execPath}' '${join(here, '..', 'server', 'test', 'fake-agent.js')}' --agent \${settings:+--settings "$settings"} \${resume:+--resume}
`);
chmodSync(claude, 0o755);

const before = await api('GET', '/assistant');
if (before.opened || before.session) throw new Error('Ghost was started before anybody opened it');
await api('POST', '/assistant/settings', { agent: 'claude' });
// Another agent at work in a project: the one whose question Ghost's badge must follow.
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));
const other = ws.sessions[0];
await until('the other agent to be ready', async () => (await fetch(`${origin}/api/sessions/peek?s=${other}`, { headers: { 'X-Ghostdev': '1' } }).then((r) => r.text())).includes('fake>'));
if ((await api('GET', '/workspaces')).some((w) => w.role)) throw new Error('a workspace with a role is listed');

// ---- pieces of page script ----
const must = (cond, message) => `(() => { const ok = (${cond}); if (!ok) throw new Error(${JSON.stringify(message)}); return ${JSON.stringify(message.replace(/^not: /, ''))} + ': ok'; })()`;
const state = (name) => `html[data-ghost="${name}"]`;
const sendOther = (text) => `fetch('/api/sessions/send', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ s: ${JSON.stringify(other)}, text: ${JSON.stringify(text)}, enter: true }) }).then((r) => r.status)`;
const configure = (patch) => `fetch('/api/assistant/settings', { method: 'POST', headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify(patch)}) }).then((r) => r.status)`;
const poll = (cond, what) => `new Promise((resolve, reject) => { const end = Date.now() + 30000; const tick = () => { if (${cond}) resolve(${JSON.stringify(what)} + ': ok'); else if (Date.now() > end) reject(new Error('never: ' + ${JSON.stringify(what)})); else setTimeout(tick, 100); }; tick(); })`;
const focusBox = `(() => { const box = [...document.querySelectorAll('#ghost-panel .cv-input')].find((el) => el.getClientRects().length && !el.disabled); if (!box) throw new Error('no message box in the panel'); box.focus(); return box.className; })()`;
const RECOGNIZER = `(() => {
  window.__ghostVoice = { started: 0, langs: [] };
  const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      window.__ghostVoice.started++;
      window.__ghostVoice.langs.push(this.lang);
      const say = (...list) => this.onresult && this.onresult({ results: list.map(([text, final]) => result(text, final)) });
      this.timers = [
        setTimeout(() => say(['start a task', false]), 150),
        setTimeout(() => say(['start a task in demo', true]), 350),
        setTimeout(() => say(['start a task in demo', true], ['and fix the', false]), 550),
        setTimeout(() => say(['start a task in demo', true], ['and fix the failing test', true]), 750),
      ];
    }
    stop() { this.timers.forEach(clearTimeout); this.onend && this.onend(); }
    abort() { this.stop(); }
  };
  // Nothing is read aloud unless asked for: count what would be.
  window.__spoken = [];
  const speak = window.speechSynthesis && window.speechSynthesis.speak.bind(window.speechSynthesis);
  if (speak) window.speechSynthesis.speak = (u) => { window.__spoken.push(u.text); };
  return 'stand-in recognizer installed';
})()`;
const heardCount = `(document.querySelector('.gh-chat').textContent.split(${JSON.stringify(HEARD)}).length - 1)`;
const press = (type, at) => `(() => { const fab = document.querySelector('#ghost-fab'); const r = fab.getBoundingClientRect(); const to = ${at || '{ x: r.x + r.width / 2, y: r.y + r.height / 2 }'};
  fab.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: true, pointerId: 7, button: 0, clientX: to.x, clientY: to.y })); return ${JSON.stringify(type)}; })()`;
const sessionsOfDemo = `import('/js/core/store.js').then((m) => m.allSessions().filter((s) => s.workspaceId === ${JSON.stringify(ws.id)}).length)`;
// Sent with the button: on a touch screen (the 390 px pass) Enter is a new line.
const SEND = `(() => { const b = [...document.querySelectorAll('#ghost-panel .cv-send')].find((x) => x.getClientRects().length && !x.disabled); if (!b) throw new Error('no send button to press'); b.click(); return 'sent with the button'; })()`;
const ask = (text) => ['--eval', focusBox, '--type', text, '--eval', SEND];
const OFFLINE = `import('/js/core/store.js').then((m) => { window.__offline = setInterval(() => { m.setOnline(false); m.setOnline(false); }, 40); return 'connection reported lost'; })`;
const ONLINE = `import('/js/core/store.js').then((m) => { clearInterval(window.__offline); m.setOnline(true); return 'connection back'; })`;

const shot = (name, extra) => {
  console.error(`\n== ${name} ==`);
  return spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--timeout', '150000', '--width', '1440,390',
    '--allow', 'tty/ticket 501', '--allow', 'chat/steps.* 404', ...extra], { stdio: 'inherit' }).status ?? 2;
};

// 1. The poses that need no conversation; nothing of Ghost is started by any of this.
const poses = shot('poses', [
  '--wait', '#ghost-fab',
  '--wait', state('idle'),
  '--eval', must(`getComputedStyle(document.querySelector('#ghost-fab .gm-float')).animationName === 'gm-float'`, 'the mascot floats'),
  '--eval', must(`document.querySelector('#ghost-fab .gh-badge').hidden`, 'no badge while nothing waits'),
  '--eval', must(`(() => { const f = document.querySelector('#ghost-fab').getBoundingClientRect(); const k = document.querySelector('#keybar'); const limit = k && !k.hidden ? k.getBoundingClientRect().top : innerHeight; return f.bottom <= limit && f.right <= innerWidth && f.left >= 0; })()`, 'the button is on screen, above the key bar'),
  '--shot', `${out}-idle`,
  // Dragged to the other side it stays there; put back, it is where it began.
  '--eval', press('pointerdown'),
  '--eval', press('pointermove', '{ x: 60, y: 300 }'),
  '--eval', press('pointerup', '{ x: 60, y: 300 }'),
  '--eval', poll(`document.querySelector('#ghost-fab').dataset.side === 'left' && document.querySelector('#ghost-fab').getBoundingClientRect().left < 20 && document.querySelector('#ghost-panel') === null`, 'dragged, the button docks at the nearer edge and opens nothing'),
  '--eval', `import('/js/core/settings.js').then((m) => { m.saveSetting('ghostRest', null); return 'rest position forgotten'; })`,
  '--eval', poll(`document.querySelector('#ghost-fab').dataset.side === 'right'`, 'the button is back on the right'),
  // Its section in the settings.
  '--eval', `import('/js/topbar/index.js').then((m) => { m.openSettings(); return 'settings opened'; })`,
  '--wait', '#ghost-settings',
  '--eval', must(`document.querySelector('#ghost-set-enabled').checked && document.querySelector('#ghost-set-agent').value === 'claude' && !document.querySelector('#ghost-set-voice').closest('.field').hidden`, 'the settings have Ghost, its agent and what happens after speaking'),
  '--eval', `document.querySelector('#ghost-settings').scrollIntoView({ block: 'center' }); 'settings scrolled to Ghost'`,
  '--shot', `${out}-settings`,
  '--key', 'Escape',
  '--sleep', '300',
  // Another session asks for an approval: the badge and the pose follow it.
  '--eval', sendOther('permission'),
  '--wait', state('needs-you'),
  '--eval', must(`document.querySelector('#ghost-fab .gh-badge').textContent === '1' && !document.querySelector('#ghost-fab .gh-badge').hidden`, 'the badge counts the approval pending in another session'),
  '--shot', `${out}-needs-you`,
  // The shortcut opens the panel.
  '--key', 'Alt+J',
  '--wait', '#ghost-panel',
  '--eval', must(`document.querySelector('#ghost-panel').dataset.state === 'needs-you' && /demo/.test(document.querySelector('.gh-waiting').textContent)`, 'the panel names the session that waits'),
  '--eval', must(`!document.querySelector('.gh-intro').hidden`, 'the introduction is shown before the first message'),
  '--shot', `${out}-panel-waiting`,
  // Answered: the badge goes.
  '--eval', sendOther('y'),
  '--wait', state('idle'),
  '--eval', must(`document.querySelector('#ghost-fab .gh-badge').hidden && document.querySelector('.gh-waiting').hidden`, 'the badge goes when the approval is answered'),
  '--shot', `${out}-panel-intro`,
  '--eval', OFFLINE,
  '--wait', state('offline'),
  '--shot', `${out}-offline`,
  '--eval', ONLINE,
  '--wait', state('idle'),
  // Turned off with the panel open: it says so, and how to turn it on again.
  '--eval', configure({ enabled: false }),
  '--wait', state('asleep'),
  '--eval', must(`/Turn Ghost on/.test(document.querySelector('.gh-banner').textContent)`, 'turned off, the panel offers to turn it on'),
  '--shot', `${out}-asleep`,
  '--click', '.gh-banner .btn',
  '--wait', state('idle'),
  '--eval', `fetch('/api/assistant', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.json()).then((s) => { if (s.opened || s.session) throw new Error('Ghost was started without a message'); return 'still not started: ok'; })`,
  '--key', 'Escape',
  '--eval', poll(`document.querySelector('#ghost-panel').hidden`, 'Escape closes the panel'),
  '--wait', '#ghost-fab',
  '--shot', `${out}-closed`,
]);

// 2. A conversation, typed and spoken.
const talk = shot('conversation', [
  '--eval', RECOGNIZER,
  '--wait', '#ghost-fab',
  '--click', '#ghost-fab',
  '--wait', '#ghost-panel',
  '--eval', focusBox,
  '--type', 'What needs me? busy:3',
  '--eval', SEND,
  '--wait', state('thinking'),
  '--shot', `${out}-thinking`,
  '--wait', state('speaking'),
  '--shot', `${out}-speaking`,
  '--eval', poll(`/Everything else is quiet/.test(document.querySelector('.gh-chat').textContent) && /What needs me\\?/.test(document.querySelector('.gh-chat').textContent)`, 'the question and the reply of the stand-in agent are in the panel'),
  '--wait', state('idle'),
  '--eval', must(`window.__spoken.length === 0`, 'nothing is read aloud unless it was turned on'),
  '--shot', `${out}-reply`,
  // Voice: tap to start, tap to stop, then the moment in which it can be taken back.
  '--eval', `window.__heardBefore = ${heardCount}`,
  '--click', '.gh-talk',
  '--wait', state('listening'),
  '--sleep', '1000',
  '--eval', must(`document.querySelector('.gh-voice-text').textContent === ${JSON.stringify(HEARD)}`, 'the words heard are shown as they come'),
  '--shot', `${out}-listening`,
  '--click', '.gh-talk',
  '--wait', '.gh-voice[data-phase="undo"]',
  '--shot', `${out}-undo`,
  '--click', '.gh-voice-undo',
  '--eval', poll(`[...document.querySelectorAll('#ghost-panel .cv-input')].some((el) => el.value.includes(${JSON.stringify(HEARD)})) && document.querySelector('.gh-voice').hidden`, 'taken back, the words are in the message box'),
  '--sleep', '600',
  '--eval', must(`${heardCount} === window.__heardBefore`, 'and they were not sent'),
  '--eval', `(() => { for (const el of document.querySelectorAll('#ghost-panel .cv-input')) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } return 'message box emptied'; })()`,
  // Spoken and not taken back: it is sent after the moment has passed.
  '--click', '.gh-talk',
  '--wait', state('listening'),
  '--sleep', '1000',
  '--click', '.gh-talk',
  '--wait', '.gh-voice[data-phase="undo"]',
  '--click', '.gh-voice-now',
  '--eval', poll(`${heardCount} === window.__heardBefore + 1`, 'what was said is sent to Ghost, once'),
  '--eval', `JSON.stringify(window.__ghostVoice)`,
  '--wait', state('idle'),
  // Held, the button listens with the panel closed; let go, the words can still be taken back.
  '--click', '.gh-head .iconbtn:last-of-type',
  '--eval', poll(`document.querySelector('#ghost-panel').hidden`, 'the panel is closed'),
  '--sleep', '300',
  '--eval', press('pointerdown'),
  '--wait', state('listening'),
  '--wait', '.gh-voice.is-floating',
  '--sleep', '900',
  '--eval', must(`document.querySelector('#ghost-panel').hidden && document.querySelector('.gh-voice-text').textContent === ${JSON.stringify(HEARD)} && /Release to send/.test(document.querySelector('.gh-voice').textContent)`, 'held, the button listens without opening the panel'),
  '--shot', `${out}-hold`,
  '--eval', press('pointerup'),
  '--wait', '.gh-voice[data-phase="undo"]',
  '--click', '.gh-voice-undo',
  '--eval', poll(`!document.querySelector('#ghost-panel').hidden && [...document.querySelectorAll('#ghost-panel .cv-input')].some((el) => el.value.includes(${JSON.stringify(HEARD)}))`, 'taken back, the panel opens with the words in the message box'),
  '--eval', `(() => { for (const el of document.querySelectorAll('#ghost-panel .cv-input')) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } return 'message box emptied'; })()`,
  // The agent fails: Ghost shows it.
  '--eval', focusBox,
  '--type', 'fail:api',
  '--eval', SEND,
  '--wait', state('error'),
  '--shot', `${out}-error`,
  // The next turn clears it; replies are read aloud once that is turned on.
  '--click', '.gh-speak',
  '--eval', focusBox,
  '--type', 'And now?',
  '--eval', SEND,
  '--eval', poll(`window.__spoken.length === 1 && /^Two things need you: api waits for your approval to run npm test/.test(window.__spoken[0])`, 'turned on, the final answer is read aloud once, without its marks'),
  '--click', '.gh-speak',
  '--wait', state('idle'),
  // Ghost's own session starts one more agent in the other workspace, then asks to end one.
  // (The stand-in runs the command for it; a real agent would decide to.) Nothing ends until
  // the user says so in the panel.
  ...ask('sh:"$GHOSTDEV_CLI" assistant start demo'),
  '--eval', `${sessionsOfDemo}.then((n) => { window.__demoBefore = n; return n + ' sessions in demo'; })`,
  '--eval', poll(`window.__demoNow > window.__demoBefore || (import('/js/core/store.js').then((m) => { window.__demoNow = m.allSessions().filter((s) => s.workspaceId === ${JSON.stringify(ws.id)}).length; }), false)`, 'Ghost started one more session in another workspace'),
  ...ask("sh:\"$GHOSTDEV_CLI\" assistant kill demo --reason \"it has been stuck for an hour\" --timeout 0"),
  '--wait', '.gh-confirm',
  '--wait', state('needs-you'),
  '--eval', must(`/demo/.test(document.querySelector('.gh-confirm').textContent) && /it has been stuck for an hour/.test(document.querySelector('.gh-confirm').textContent)`, 'the request names the session and gives the reason'),
  '--shot', `${out}-confirm`,
  '--click', '.gh-confirm .gh-deny',
  '--eval', poll(`!document.querySelector('.gh-confirm')`, 'refused, the card goes'),
  '--sleep', '1500',
  '--eval', `${sessionsOfDemo}.then((n) => { if (n !== window.__demoNow) throw new Error('a session ended although the user refused'); return 'refused, nothing ended: ok'; })`,
  '--wait', state('idle'),
  ...ask("sh:\"$GHOSTDEV_CLI\" assistant kill demo --reason \"it has been stuck for an hour\" --timeout 0"),
  '--wait', '.gh-confirm',
  '--click', '.gh-confirm .gh-approve',
  '--eval', poll(`!document.querySelector('.gh-confirm') && (import('/js/core/store.js').then((m) => { window.__demoAfter = m.allSessions().filter((s) => s.workspaceId === ${JSON.stringify(ws.id)}).length; }), window.__demoAfter === window.__demoNow - 1)`, 'allowed, one session of the other workspace ended'),
]);

// 3. No motion wanted: every animation of the mascot and the panel is off.
const still = shot('reduced motion', [
  '--reduced-motion',
  '--wait', '#ghost-fab',
  '--eval', must(`matchMedia('(prefers-reduced-motion: reduce)').matches`, 'the page is told to reduce motion'),
  '--click', '#ghost-fab',
  '--wait', '#ghost-panel',
  '--sleep', '400',
  '--eval', must(`[...document.querySelectorAll('.gm, .gm *, .gh-fab, .gh-panel, .gh-voice, .gh-voice *')].every((el) => getComputedStyle(el).animationName === 'none')`, 'no element of Ghost has an animation'),
  '--eval', must(`document.getAnimations().filter((a) => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest('.gm, .gh-fab, .gh-panel, .gh-voice')).length === 0`, 'nothing of Ghost is animating'),
  '--shot', `${out}-reduced`,
]);

const after = await api('GET', '/assistant');
console.error(`\nGhost at the end: state ${after.state}, agent ${after.agentUsed}, session ${after.session}`);
if (after.agentUsed !== 'claude') { console.error('Ghost ran on an agent other than the stand-in'); process.exit(2); }
console.error(`poses: ${poses}, conversation: ${talk}, reduced motion: ${still}`);
process.exit(poses || talk || still);
