'use strict';
// Removes what looks like a secret from text that is about to be stored and shown: command
// summaries, prompts, error lines. A safety net, not a guarantee.

const VALUE = String.raw`("[^"]*"|'[^']*'|[^\s"',;&|)]+)`;
const NAMED = String.raw`[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*`;

const RULES = [
  // Authorization: Bearer x, Cookie: a=b, x-api-key: x
  [new RegExp(String.raw`((?:proxy-)?authorization|cookie|x-api-key|x-auth-token)(\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?${VALUE}`, 'gi'), '$1$2***'],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  // --password x, --api-key x
  [new RegExp(String.raw`(--(?:password|passwd|token|secret|api-?key|access-key|client-secret)[\w-]*)(\s+)${VALUE}`, 'gi'), '$1$2***'],
  // PASSWORD=x, "token": "x", client_secret: x
  [new RegExp(String.raw`\b(${NAMED})(["']?\s*[=:]\s*)${VALUE}`, 'gi'), '$1$2***'],
  // curl -u user:x, https://user:x@host
  [/(\s(?:-u|--user)\s+["']?[^\s:"']+:)[^\s"']+/g, '$1***'],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:)[^\s/@]+@/gi, '$1***@'],
  [/\b(sshpass\s+-p\s*|mysql(?:dump)?\b[^|;&\n]*\s-p)[^\s]+/g, '$1***'],
  // Well-known key formats, wherever they appear.
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\d{8,10}:[A-Za-z0-9_-]{35})/g, '***']
];

function redact(text) {
  // Bounded before matching; callers keep far less than this.
  let out = String(text === undefined || text === null ? '' : text).slice(0, 4000);
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

// One line of at most `max` characters, without secrets or control characters.
function summaryLine(text, max) {
  const line = redact(text).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join('')}…`;
}

module.exports = { redact, summaryLine };
