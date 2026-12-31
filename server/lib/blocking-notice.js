'use strict';
// A screen of an agent's CLI that stops it until somebody presses a key, and that no hook tells
// about: a change of terms, a warning at the first start, "press enter to continue". Nobody may be
// looking at that terminal, so the session shows as needing the user, with the notice's own words.
//
// Every one of them waits for the user, but for those in KNOWN: notices that only inform, read
// in full by a person before they were added here, where "continue" changes nothing. In a session
// nobody attends (a crew, an automation) ghostdev answers those itself and says so in the inbox. A dialog
// that asks for a decision or an acceptance never belongs in the list. docs/providers.md.
const { analyzePane } = require('./detect');
const { AUTO_MODE_ENDS } = require('./providers/auto-mode');

const strip = (text) => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const RULE = /^\s*[─━═]{4,}\s*$/;
const CONTINUE = /\b(?:enter|return|space|any key)\s+to\s+(?:continue|proceed|dismiss|acknowledge)\b/i;
const CHOOSE = /\benter to (?:confirm|select|accept)\b|\besc to (?:cancel|exit)\b/i; // also in menus the user opened
const TEXT = 1500;

const KNOWN = [
  // Seen with Claude Code 2.1.358 on 2026-12-31. After `until` it cannot be true any more.
  { id: 'claude.autoModeBilling', until: AUTO_MODE_ENDS, footer: /^enter to continue\b/i,
    all: [/^We're changing auto mode to no longer charge for classifier requests in Claude Code\. However, this session isn't eligible\b/, /\bAuto mode works for now, and its classifier requests are billed as before\./] }
];

// { text, detail, id } or null. `startup`: the agent has not had a turn yet, so a menu on its
// screen is not one that the user opened. `claude`: its input box says that nothing blocks it.
function readNotice(screen, { startup = false, claude = true } = {}) {
  if (claude && analyzePane(screen).box) return null;
  const lines = strip(screen).split('\n').map((l) => l.replace(/^\s*[│┃|]\s?|\s*[│┃|]\s*$/g, '').trimEnd());
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let end = -1;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 3; i--) {
    if (!lines[i].trim()) continue;
    seen++;
    if (CONTINUE.test(lines[i]) || (startup && CHOOSE.test(lines[i]))) { end = i; break; }
  }
  if (end < 0) return null;
  let start = end;
  while (start > 0 && end - start < 40 && !RULE.test(lines[start - 1])) start--;
  const body = lines.slice(start, end).map((l) => l.trim()).filter((l) => l && !RULE.test(l) && !/^(?:[❯›>]\s*)?(?:\d+\.\s*)?(?:Yes|No)\b/.test(l));
  const footer = lines[end].trim();
  const text = (body.length ? body : [footer]).join('\n').slice(0, TEXT);
  const flat = text.replace(/\s+/g, ' ');
  const known = KNOWN.find((k) => k.footer.test(footer) && k.all.every((re) => re.test(flat)));
  return { text, detail: flat.length > 200 ? `${flat.slice(0, 199)}…` : flat, id: known ? known.id : null };
}

// Whether ghostdev may answer it where nobody attends.
const answerable = (notice, now = Date.now()) => {
  const known = notice && notice.id && KNOWN.find((k) => k.id === notice.id);
  return !!known && now < known.until;
};

module.exports = { readNotice, answerable, KNOWN };
