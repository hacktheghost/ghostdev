'use strict';
// What a pane's screen says: the Claude Code UI heuristic, and a generic activity detector.
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Claude state from the visible screen, verified against Claude Code 2.1.358. Claude's UI
// changes between releases, so these are intentionally easy to find and edit.
// See docs/claude-status.md.
//   input box present (a "❯" line right under a horizontal rule, rule again below):
//       busy  = "esc to interrupt" in the footer, or a spinner line just above the box
//               ("✶ Crystallizing…", "* Burrowing… (4m 8s · ↓ 21.6k tokens)",
//               "✻ Waiting for 3 background agents to finish")
//       input = otherwise (dialog text left in the scrollback is ignored)
//   no input box (a dialog replaced it):
//       perms = permission / trust / question dialog
//       busy  = spinner or "esc to interrupt"
//       input = other menus (RE_READY), else busy
// ---------------------------------------------------------------------------
const RE_PERMS = /Do you want to (?:proceed|make|create|run|allow|apply|edit|overwrite|delete|use)|Would you like to proceed\?|Yes, and don'?t ask again|No, and tell Claude|❯\s*\d+\.\s*(?:Yes|Allow)\b|Trust this (?:folder|repository)\?|Do you trust the files|Enter to select · ↑\/↓|\b\d+\.\s*Type something\b/i;
const RE_BUSY = /esc to interrupt|Waiting for \d+ background \w+ to finish|^\s*[·✢✳✶✻✽✺✷✸✹*]\s+[^\n]{0,80}?…(?:\s*\(|[ \t]*(?:$|Jump to))/m;
const RE_READY = /^[❯!](?:\s|$)|esc to (?:cancel|exit)|enter to (?:confirm|save|select)/im;
const RE_RULE = /^\s*─{4,}/;
const RE_PROMPT = /^[❯!](?:\s|$)/;

// { state: 'busy'|'input'|'perms', box: whether the input box is on screen }
function analyzePane(text) {
  const lines = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let box = -1;
  for (let i = lines.length - 2; i >= Math.max(1, lines.length - 40); i--) {
    if (RE_PROMPT.test(lines[i]) && RE_RULE.test(lines[i - 1]) && lines.slice(i + 1).some((l) => RE_RULE.test(l))) { box = i; break; }
  }
  if (box >= 0) {
    // Above the box only spinner lines count: transcript text may quote "esc to interrupt".
    const above = lines.slice(Math.max(0, box - 9), box - 1).filter((l) => !/esc to interrupt/.test(l));
    const footer = lines.slice(box + 1).filter((l) => /esc to interrupt/.test(l));
    return { state: RE_BUSY.test(above.concat(footer).join('\n')) ? 'busy' : 'input', box: true };
  }
  const tail = lines.slice(-15).join('\n');
  const state = RE_PERMS.test(tail) ? 'perms' : RE_BUSY.test(tail) ? 'busy' : RE_READY.test(tail) ? 'input' : 'busy';
  return { state, box: false };
}

const classifyPane = (text) => analyzePane(text).state;

// Screens of panes, captured again only when they may have changed.
function createScreens(captureMany) {
  const cache = new Map(); // pane id -> { text, capturedAt, outputAt, size }

  const stale = (pane, entry, now) => !entry ||
    entry.outputAt !== pane.outputAt || entry.size !== pane.size ||
    now - entry.capturedAt > 5000 ||
    (now / 1000 - pane.outputAt < 2 && now - entry.capturedAt >= 700); // output in the last second or so

  return {
    async refresh(panes) {
      const now = Date.now();
      const wanted = panes.filter((p) => stale(p, cache.get(p.id), now));
      if (!wanted.length) return;
      const texts = await captureMany(wanted.map((p) => p.id));
      for (const pane of wanted) {
        const text = texts.get(pane.id);
        if (text !== undefined) cache.set(pane.id, { text, capturedAt: now, outputAt: pane.outputAt, size: pane.size });
      }
    },
    get: (paneId) => cache.get(paneId),
    prune(ids) {
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    }
  };
}

const QUIET_MS = 4000;

// Generic agents: busy while the screen changed within the last `quietMs`.
function createActivity({ quietMs = QUIET_MS } = {}) {
  const panes = new Map(); // pane id -> { hash, size, changedAt }
  return {
    observe(pane, screen, now = Date.now()) {
      const hash = crypto.createHash('sha1').update(screen.text).digest('base64');
      const entry = panes.get(pane.id);
      // First look: trust tmux's last output time, so an idle agent is not reported busy.
      if (!entry) panes.set(pane.id, { hash, size: screen.size, changedAt: pane.outputAt ? pane.outputAt * 1000 : now });
      else if (entry.size !== screen.size) Object.assign(entry, { hash, size: screen.size }); // a resize reflows
      else if (entry.hash !== hash) Object.assign(entry, { hash, changedAt: now });
    },
    busy(paneId, now = Date.now()) {
      const entry = panes.get(paneId);
      return !entry || now - entry.changedAt < quietMs;
    },
    prune(ids) {
      for (const id of panes.keys()) if (!ids.has(id)) panes.delete(id);
    }
  };
}

module.exports = { QUIET_MS, analyzePane, classifyPane, createScreens, createActivity };
