'use strict';
// May the server type a line into this pane? `screen` is `tmux capture-pane -e` output (with
// colour sequences). Returns null when it is safe, else why not. When in doubt: no.
const { analyzePane } = require('./detect');

const SGR = /\x1b\[([0-9;]*)m/g;
const strip = (text) => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
const RULE = /^\s*─{4,}/;

// Approval dialogs of agents without hooks, where the "waiting" state is only a quiet screen.
// Typing into one could answer it.
const APPROVAL = new RegExp([
  String.raw`\b(Do you want|Would you like)\b`, String.raw`\b(Allow|Approve|Apply)\b[^\n]{0,60}\?`, String.raw`\(y\/n\)|\[y\/n\]`,
  String.raw`^\s*[│┃|]?\s*[❯›>●▶]?\s*1\.\s*(Yes|Allow|Approve)\b`, String.raw`\bYes, (proceed|allow|and)\b`,
  String.raw`\bPress enter to (confirm|continue)\b`, String.raw`Waiting for user confirmation`, String.raw`Permission required`
].join('|'), 'im');

// Characters of a line that are neither dim (placeholders, suggestions) nor inverse (cursor).
function solidText(line) {
  let dim = false, inverse = false, out = '', at = 0;
  const take = (chunk) => { if (!dim && !inverse) out += strip(chunk); };
  SGR.lastIndex = 0;
  for (let m; (m = SGR.exec(line));) {
    take(line.slice(at, m.index));
    at = SGR.lastIndex;
    const codes = m[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 38 || c === 48 || c === 58) i += codes[i + 1] === 2 ? 4 : 2; // colour arguments
      else if (c === 0) dim = inverse = false;
      else if (c === 2) dim = true;
      else if (c === 22) dim = false;
      else if (c === 7) inverse = true;
      else if (c === 27) inverse = false;
    }
  }
  take(line.slice(at));
  return out;
}

// Claude Code's input box: what the user has typed and not sent, or bash mode.
function claudeBox(screen) {
  const styled = String(screen).split('\n');
  const plain = styled.map(strip);
  while (plain.length && !plain[plain.length - 1].trim()) plain.pop();
  for (let i = plain.length - 2; i >= 1; i--) {
    if (!/^[❯!](?:\s|$)/.test(plain[i]) || !RULE.test(plain[i - 1])) continue;
    const end = plain.findIndex((l, j) => j > i && RULE.test(l));
    if (end < 0) continue;
    if (plain[i][0] === '!') return 'bash-mode';
    const typed = [solidText(styled[i]).replace(/^\s*❯/, ''), ...styled.slice(i + 1, end).map(solidText)];
    return typed.join('').trim() ? 'draft' : null;
  }
  return 'dialog';
}

// The last line that starts with the agent's prompt sign: what was typed after it, unsent.
function promptDraft(screen, sign) {
  const styled = String(screen).split('\n');
  for (let i = styled.length - 1; i >= 0; i--) {
    if (!strip(styled[i]).trimStart().startsWith(sign)) continue;
    return solidText(styled[i]).trimStart().replace(sign, '').trim() ? 'draft' : null;
  }
  return null;
}

// `traits` is the agent's `screen` (agent-traits.js), when it declares one.
function typingHazard(detect, screen, traits = null) {
  const plain = strip(screen);
  if (detect === 'claude-hooks') {
    const seen = analyzePane(plain);
    if (!seen.box) return 'dialog';
    if (seen.state !== 'input') return seen.state;
    return claudeBox(screen);
  }
  const lines = plain.split('\n').filter((l) => l.trim());
  if (APPROVAL.test(lines.slice(-25).join('\n'))) return 'approval';
  return traits && traits.prompt ? promptDraft(screen, traits.prompt) : null;
}

module.exports = { typingHazard, solidText };
