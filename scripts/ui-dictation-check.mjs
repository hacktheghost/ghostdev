#!/usr/bin/env node
// Looks at voice dictation in the chat view and on the on-screen key bar. Run it inside a
// throwaway stack:
//
//   scripts/ui-stack.sh --fake-clis --open --demo -- node scripts/ui-dictation-check.mjs [--out PREFIX]
//
// Headless Chromium has no microphone and no speech service, so the page's recognizer is
// replaced by a stand-in that "hears" a fixed sentence: what is checked is ghostdev's side
// (the button, the review box, that nothing is typed before the confirmation), not a browser's
// recognition. Screenshots: PREFIX-chat-W.png (the review box over the chat), PREFIX-chat-done-W.png
// (the text in the message box, not sent) at 1440 and 390 px, PREFIX-keys-390.png (from the key bar).
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_WORK: work } = process.env;
if (!origin || !entry || !work) {
  console.error('ui-dictation-check: run it through scripts/ui-stack.sh --fake-clis --open --demo -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '/tmp/ghostdev-dictation';

const api = async (method, path, body) => {
  const res = await fetch(`${origin}/api${path}`, {
    method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// The chat view is offered for Claude Code. The stack's stand-in only prints a version and
// exits; this one stays, reading what is typed into it, so the message box is usable.
const claude = join(work, 'bin', 'claude');
writeFileSync(claude, '#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\necho "stand-in agent: waiting"\nexec cat\n');
chmodSync(claude, 0o755);
const created = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
const ws = await until('the workspace', async () => (await api('GET', '/workspaces')).find((w) => w.id === created.id && w.status === 'ready'));

// The stand-in recognizer: two phrases it settles on, then words still being heard. It counts
// what is asked of it, so the run can say which language the page requested.
const FAKE = `(() => {
  window.__dictation = { started: 0, langs: [] };
  const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      window.__dictation.started++;
      window.__dictation.langs.push(this.lang);
      const say = (...list) => this.onresult && this.onresult({ results: list.map(([text, final]) => result(text, final)) });
      this.timers = [
        setTimeout(() => say(['make the header', false]), 150),
        setTimeout(() => say(['make the header sticky', true]), 350),
        setTimeout(() => say(['make the header sticky', true], ['and keep the', false]), 550),
        setTimeout(() => say(['make the header sticky', true], ['and keep the logo on the left', true], ['on phones', false]), 750),
      ];
    }
    stop() { this.timers.forEach(clearTimeout); this.onend && this.onend(); }
    abort() { this.stop(); }
  };
  return 'stand-in recognizer installed';
})()`;
const select = `import('/js/workbench/index.js').then((m) => { m.select(${JSON.stringify(ws.id)}); return m.currentWorkspace()?.name; })`;
const sent = `fetch('/api/sessions/peek?s=${ws.sessions[0]}', { headers: { 'X-Ghostdev': '1' } }).then((r) => r.text()).then((text) => (text.includes('sticky') ? 'IN TERMINAL' : 'not in terminal'))`;
const shot = (extra) => spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--timeout', '90000', '--allow', 'tty/ticket 501', ...extra], { stdio: 'inherit' }).status ?? 2;

// The chat view: dictate, look at the review box, confirm, and the text is in the message box.
// The stand-in agent keeps no conversation, so the chat's own request for it answers 404.
const chat = shot(['--width', '1440,390', '--allow', 'chat/steps.* 404',
  '--eval', select, '--eval', FAKE,
  // The face is remembered per session, so a second pass may already be on the chat.
  '--wait', '.cv-switch, .cv-mic', '--eval', `document.querySelector('.cv-switch:not([hidden])')?.click(); 'chat face'`, '--wait', '.cv-mic',
  '--eval', `document.querySelector('.cv-input').value = ''; 'message box emptied'`,
  '--click', '.cv-mic', '--wait', 'dialog[open] .dict', '--sleep', '1000',
  '--eval', `JSON.stringify({ box: document.querySelector('.dict-text').value, interim: document.querySelector('.dict-interim').textContent, status: document.querySelector('.dict-status').textContent, lang: window.__dictation.langs, messageBox: document.querySelector('.cv-input').value })`,
  '--shot', `${out}-chat`,
  '--click', 'dialog[open] .dict .btn.primary', '--sleep', '400',
  '--eval', `JSON.stringify({ dialogOpen: !!document.querySelector('dialog[open]'), messageBox: document.querySelector('.cv-input').value })`,
  '--eval', sent,
  '--out', `${out}-chat-done`,
]);

// The key bar over a terminal (phone width only: the bar is for touch screens).
const keys = shot(['--width', '390',
  '--eval', select, '--eval', FAKE,
  '--eval', `localStorage.removeItem('ghost.dev.chat.faces'); document.querySelector('.cv-faces .seg:not(.on)')?.click(); 'terminal face'`,
  '--wait', '#keybar .key-icon', '--click', '#keybar .key-icon', '--wait', 'dialog[open] .dict', '--sleep', '1000',
  '--eval', `document.querySelector('.dict .btn.primary').textContent + ' | ' + document.querySelector('.dict-text').value`,
  '--eval', sent,
  '--shot', `${out}-keys`,
  // Cancelling types nothing.
  '--click', 'dialog[open] .dict .ask-actions .btn:not(.primary)', '--sleep', '500',
  '--eval', sent,
  // Confirming hands the text to xterm's own paste, as the Paste key does. This stack has no
  // terminal host behind xterm, so what paste() was given is recorded instead of read back.
  '--eval', `import('/js/workbench/index.js').then((m) => { m.activeTerm().paste = (text) => { window.__pasted = text; }; return 'paste recorded'; })`,
  '--click', '#keybar .key-icon', '--wait', 'dialog[open] .dict', '--sleep', '1000',
  '--click', 'dialog[open] .dict .btn.primary', '--sleep', '500',
  '--eval', `JSON.stringify({ dialogOpen: !!document.querySelector('dialog[open]'), pasted: window.__pasted })`,
]);
process.exit(chat || keys);
