'use strict';
// Secret values stay on the server. In file text each one becomes a placeholder that says nothing
// about it and is swapped back when the text is saved; in structured views a value becomes
// { set: true }. This keeps secrets off the screen; it is not access control (whoever can use
// ghostdev can also open a terminal).
const crypto = require('crypto');
const json = require('./json');

const KEY = crypto.randomBytes(32);
const PLACEHOLDER = /__ghostdev_secret_[0-9a-f]{12}__/g;

const snake = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
const SECRET_NAME = /(?:^|_)(?:api_?key|token|secret|password|passwd|pwd|credentials?|private_key|access_key|cookie|auth|authorization)(?:_|$)/;
// A "…Helper" key names the command that prints a secret, not the secret.
const isSecretName = (key) => SECRET_NAME.test(snake(key)) && !/helper$/i.test(key);
const SECRET_FLAG = /^--?(?:api[_-]?key|token|auth[_-]?token|secret|password|client[_-]?secret|access[_-]?key)$/i;
const HARMLESS = /^(?:|true|false|yes|no|on|off|null|none|\d{1,12})$/i;
// "${TOKEN}" or "Bearer $TOKEN": the name of a variable, nothing to hide.
const REFERENCE = /^(?:(?:Bearer|Basic|Token|token)\s+)?\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/;
// Stand-ins that documentation uses where a token would go.
const EXAMPLE = /^(?:your|x{3,}|\*{3,}|\.{3}|<|\$|%|\{\{|changeme|example|placeholder|redacted|dummy)/i;

// Each pattern matches the secret itself, not what introduces it, or has the secret as a group
// at its end. The group is for what follows a run of blanks: a lookbehind holding "[ \t]+" is
// tried from every position and takes quadratic time on one long line of spaces.
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // Well known token formats.
  /\b(?:sk-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g,
  /\b(?:glpat-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{30,})/g,
  /\b(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\d{8,10}:AA[A-Za-z0-9_-]{32,35})/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // scheme://user:password@host
  /(?<=[a-z][a-z0-9+.-]*:\/\/[^/\s:@"'\\]*:)[^/\s@"'$\\]+(?=@)/gi,
  // ?token=…  --api-key …  SOME_TOKEN=…
  /(?<=[?&](?:api[_-]?key|access[_-]?token|token|key|secret|password|sig|signature)=)[^&\s"'#$<\\]{6,}/gi,
  /(?<=--(?:api[_-]?key|token|password|secret|client[_-]secret|auth[_-]?token)[= ](?:\\?["'])?)[^\s"'$<>\\-][^\s"'$<>\\]{5,}/gi,
  /(?<=\b[A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)=(?:\\?["'])?)[^\s"'$<>{}[\]\\`;&|()]{6,}/g,
  // An env block in YAML frontmatter.
  /^[ \t]+[A-Z][A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[ \t]*:[ \t]+["']?([^\s"'$<>{}[\]]{6,})/gm,
  // Authorization: Bearer …, X-Api-Key: …
  /\b(?:Bearer|Basic|[Tt]oken)[ \t]+((?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,})/g,
  /\b(?:Authorization|X-Api-Key|X-Auth-Token|Api-Key)[ \t]*:[ \t]*((?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,})/gi
];

function spans(text) {
  const found = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      // What closes a rule or a sentence after the secret stays visible.
      const whole = match[1] === undefined ? match[0] : match[1];
      const from = match.index + match[0].length - whole.length;
      const secret = whole.replace(/[)\]`;,.]+$/, '');
      if (secret && !EXAMPLE.test(secret) && !secret.startsWith('__ghostdev_secret_')) found.push([from, from + secret.length]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, to] of found) {
    const last = merged[merged.length - 1];
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

// The secrets of one document: what each placeholder stands for, as written and as a value.
function createVault() {
  const written = new Map(), values = new Map();
  const hide = (value, asWritten = value) => {
    const placeholder = `__ghostdev_secret_${crypto.createHmac('sha256', KEY).update(value).digest('hex').slice(0, 12)}__`;
    written.set(placeholder, asWritten);
    values.set(placeholder, value);
    return placeholder;
  };
  const back = (map, text) => text.replace(PLACEHOLDER, (p) => {
    if (!map.has(p)) throw Object.assign(new Error('the text has a secret placeholder that is not from this file: reload it'), { secret: true });
    return map.get(p);
  });
  return {
    hide,
    // Text that only looks like a placeholder stays what it is.
    keep(text) { for (const [p] of text.matchAll(PLACEHOLDER)) { written.set(p, p); values.set(p, p); } },
    get count() { return written.size; },
    restoreText: (text) => back(written, text), // into file text
    restoreValue: (value) => back(values, value), // into a decoded string
    // restoreText, and where in the result each secret went: { text, spans: [[from, to]] }.
    restoreSpans(text) {
      const spans = [];
      let out = '', last = 0;
      for (const match of text.matchAll(PLACEHOLDER)) {
        const secret = back(written, match[0]);
        out += text.slice(last, match.index);
        if (secret !== match[0]) spans.push([out.length, out.length + secret.length]);
        out += secret;
        last = match.index + match[0].length;
      }
      return { text: out + text.slice(last), spans };
    },
    // The secrets, as written and as values, that the placeholders in `text` stand for.
    secretsIn(text) {
      const found = new Set();
      for (const [p] of String(text).matchAll(PLACEHOLDER)) {
        for (const map of [written, values]) if (map.has(p) && map.get(p) !== p) found.add(map.get(p));
      }
      return [...found];
    }
  };
}

const replace = (text, edits) => edits.sort((a, b) => b[0] - a[0])
  .reduce((out, [from, to, insert]) => out.slice(0, from) + insert + out.slice(to), text);

const maskString = (text, vault = createVault(), hidden = []) => replace(text, spans(text).map(([a, b]) => {
  hidden.push([a, b]);
  return [a, b, vault.hide(text.slice(a, b))];
}));

// Whether the string at `path` of a settings or MCP document is secret because of where it is.
function secretAt(path, value) {
  if (HARMLESS.test(value) || REFERENCE.test(value)) return false;
  const key = path[path.length - 1], parent = path[path.length - 2];
  if (parent === 'headers' || (parent === 'env' && path.includes('mcpServers'))) return true;
  return typeof key === 'string' && isSecretName(key);
}

// JSON that does not parse still has to be shown so it can be fixed.
function maskBrokenJson(text, vault) {
  const hidden = text.replace(/("(?:env|headers)"\s*:\s*\{)([^{}]*)(\}|$)/g, (all, head, body, tail) =>
    head + body.replace(/(:\s*")((?:[^"\\]|\\.)*)(?=")/g, (m, colon, value) => (secretAt(['mcpServers', 'env', ''], value) ? colon + vault.hide(value) : m)) + tail);
  const named = hidden.replace(/("((?:[^"\\]|\\.)*)"\s*:\s*")((?:[^"\\]|\\.)*)(?=")/g, (m, head, key, value) =>
    (isSecretName(key) && !HARMLESS.test(value) && !REFERENCE.test(value) && !value.startsWith('__ghostdev_') ? head + vault.hide(value) : m));
  return maskString(named, vault);
}

function maskJson(text, vault, hidden = []) {
  let root;
  try { root = json.parse(text); } catch (e) { hidden.broken = true; return maskBrokenJson(text, vault); }
  const edits = [];
  const visit = (node, path, afterFlag) => {
    if (node.type === 'string') {
      const value = json.valueOf(text, node);
      const from = node.start + 1, to = node.end - 1;
      if (afterFlag ? value !== '' && !REFERENCE.test(value) : secretAt(path, value)) {
        edits.push([from, to, vault.hide(value, text.slice(from, to))]);
        return;
      }
      // Structured views mask the decoded string: the same secrets must be gone from the file text.
      const inside = spans(value).map(([a, b]) => value.slice(a, b));
      inside.forEach((secret) => vault.hide(secret));
      const raw = text.slice(from, to);
      const found = spans(raw).map(([a, b]) => [a, b, vault.hide(raw.slice(a, b))]);
      const left = replace(raw, found.map((edit) => edit.slice()));
      if (inside.some((secret) => !raw.includes(secret) || left.includes(secret))) edits.push([from, to, vault.hide(value, raw)]);
      else for (const [a, b, placeholder] of found) edits.push([from + a, from + b, placeholder]);
    } else if (node.members) {
      node.members.forEach((member, i) => {
        const before = node.type === 'array' && i > 0 && node.members[i - 1].value;
        visit(member.value, [...path, node.type === 'object' ? member.key : i],
          !!before && before.type === 'string' && SECRET_FLAG.test(json.valueOf(text, before)));
      });
    }
  };
  visit(root, [], false);
  for (const [from, to] of edits) hidden.push([from, to]);
  return replace(text, edits);
}

// `json` files are masked by structure as well as by pattern.
function maskDocument(text, isJson, vault = createVault()) {
  const out = { text: isJson ? maskJson(text, vault) : maskString(text, vault), vault, masked: vault.count };
  vault.keep(text);
  return out;
}

// For structured views: env and header values of an MCP server.
function maskValue(value) {
  const reference = REFERENCE.exec(String(value));
  return reference ? { set: true, ref: reference[1] || reference[2] } : { set: true };
}

const maskArgs = (args, vault = createVault()) => args.map((arg, i) => {
  const text = String(arg);
  return i > 0 && SECRET_FLAG.test(String(args[i - 1])) && !REFERENCE.test(text) && text ? vault.hide(text) : maskString(text, vault);
});

const hasPlaceholder = (text) => new RegExp(PLACEHOLDER.source).test(text);

// Is every one of `spans` of `text` something that masking hides again? A placeholder moved to
// where its value would be shown fails this: saving it would put the secret on the screen.
function staysHidden(text, isJson, spans) {
  if (!spans.length) return true;
  const hidden = [];
  if (isJson) maskJson(text, createVault(), hidden); else maskString(text, createVault(), hidden);
  if (hidden.broken) return true; // not JSON: such a file is not saved
  return spans.every(([from, to]) => hidden.some(([a, b]) => a <= from && to <= b));
}

module.exports = { createVault, maskDocument, maskString, maskValue, maskArgs, hasPlaceholder, isSecretName, staysHidden };
