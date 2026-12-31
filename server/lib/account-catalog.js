'use strict';
// How each built-in agent signs in to its provider: the CLI's own official commands, and
// nothing else. ghostdev implements no OAuth of its own, holds no client id of anybody, and
// never opens the credential files of a CLI. Sources, per command: docs/research/agent-auth.md.
//
//   status   the CLI's own non-interactive answer to "am I signed in?" (none of these sends a
//            prompt); parse(result) -> { state: 'in'|'out'|'unknown', label, plan, method }
//   file     only where there is no such command: the documented credentials file, whose
//            existence (never its contents) says that something was saved
//   check    where there is no status command but more than one file's existence can be told:
//            an async (env, home) -> { state, label, plan, method }. It reads no credential
//            file; a settings file may be read for the one field that names the auth type
//   signin   the arguments of the official sign-in. `remote`: for a browser on another
//            machine; `local`: the browser of the machine the CLI runs on
//   flow     what the remote sign-in asks of the user: 'code' (type a code on the page),
//            'paste' (paste the page's code in the terminal), 'inside' (a menu of the program)
//   inside   the command typed inside the program, for CLIs without a sign-in subcommand
//   signout  the arguments of the official sign-out, or null (it is only offered inside)
//   links    where that CLI's sign-in pages live (see signInUrl below)
//   apiKey   the documented environment variable for a key, for interactive sessions
//   home     the documented variable that moves the CLI's whole configuration, sign-in
//            included: what makes several accounts possible
const P = require('path');
const fsp = require('fs').promises;
const { exists } = require('./util');

const EMAIL = /[^\s@<>()"']+@[^\s@<>()"',]+\.[A-Za-z]{2,}/;
const clean = (value, max = 120) => (typeof value === 'string' && value.trim() ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max) : null);
const answer = (state, fields = {}) => Object.assign({ state, label: null, plan: null, method: null }, fields);

function claudeStatus({ stdout }) {
  let j;
  try { j = JSON.parse(stdout); } catch (e) { return answer('unknown'); }
  if (!j || typeof j.loggedIn !== 'boolean') return answer('unknown');
  if (!j.loggedIn) return answer('out');
  return answer('in', { label: clean(j.email) || clean(j.orgName), plan: clean(j.subscriptionType, 40), method: clean(j.authMethod, 40) });
}

// The sentence for an API key ends with part of that key: it is recognised, never passed on.
function codexStatus({ code, stdout, stderr }) {
  const text = `${stdout}\n${stderr}`;
  if (/^Not logged in/m.test(text)) return answer('out');
  if (code !== 0) return answer('unknown');
  if (/^API key configured/m.test(text)) return answer('in', { method: 'api-key' });
  return /^Logged in using ChatGPT/m.test(text) ? answer('in', { method: 'chatgpt' }) : /^Logged in using/m.test(text) ? answer('in') : answer('unknown');
}

function antigravityStatus({ code, stdout, stderr }) {
  const text = `${stdout}\n${stderr}`;
  const m = /Signed in as (\S+)(?: \(([^)]{1,60})\))?/.exec(text);
  if (code === 0) return answer('in', m ? { label: clean((EMAIL.exec(m[1]) || [m[1]])[0]), method: clean(m[2], 60) } : {});
  return code === 1 ? answer('out') : answer('unknown');
}

function kiroStatus({ code, stdout, stderr }) {
  const text = `${stdout}\n${stderr}`;
  const m = /Logged in with ([^\n(]{1,60})/.exec(text);
  if (code === 0 && m) return answer('in', { label: clean((EMAIL.exec(text) || [])[0]), method: clean(m[1], 60) });
  return /not logged in/i.test(text) ? answer('out') : answer('unknown');
}

// Qwen Code keeps the sign-in of each of its two account types in a file of its own. Only the
// existence of that file is ever looked at, never its contents (it holds the tokens).
const QWEN_SIGNIN_FILES = { 'qwen-oauth': 'oauth_creds.json', 'qwen-subscription': 'subscription_credentials.json' };

// Qwen Code has no command that says whether it is signed in: its `auth` subcommand was removed,
// and `-p "/status"` names the configured type. Without a sign-in that one stops with an error about
// the model instead ("The selected model, qwen4-max, is no longer available"), which other causes
// share, and it takes 1.6 s (0.34.0, 2026-12-29). So the chosen auth
// type is read from settings.json — settings, not a credential; only that one field is taken
// from it and nothing else it holds is kept or passed on — and the sign-in of that type is the
// existence of its file. The CLI refreshes that file on its own, so a saved one is a working
// sign-in; a revoked or expired one cannot be told apart without opening it, which is never done.
async function qwenCheck(env, home) {
  const dir = env.QWEN_HOME || P.join(home, '.qwen');
  let type = null;
  try {
    const settings = JSON.parse(await fsp.readFile(P.join(dir, 'settings.json'), 'utf8'));
    const chosen = settings && settings.security && settings.security.auth && settings.security.auth.selectedType;
    if (typeof chosen === 'string') type = chosen;
  } catch (e) { /* no settings file, or it cannot be read */ }
  const name = QWEN_SIGNIN_FILES[type];
  if (typeof name === 'string') return { state: (await exists(P.join(dir, name))) ? 'in' : 'out', method: type };
  // No chosen type, or an API-key one (its key lives in the environment, not a file): a saved
  // account sign-in still shows, by the file it keeps.
  for (const [kind, file] of Object.entries(QWEN_SIGNIN_FILES)) {
    if (await exists(P.join(dir, file))) return { state: 'in', method: kind };
  }
  return { state: 'unknown' };
}

const CATALOG = {
  claude: {
    provider: 'Anthropic',
    status: { args: ['auth', 'status', '--json'], parse: claudeStatus },
    // Without a browser the command prints a second address whose page shows a code to paste.
    signin: { remote: ['auth', 'login'], local: ['auth', 'login'] }, flow: 'paste',
    signout: ['auth', 'logout'],
    links: [{ host: 'claude.ai' }, { host: 'claude.com' }, { host: 'platform.claude.com' }],
    apiKey: { env: 'ANTHROPIC_API_KEY', page: 'https://platform.claude.com/settings/keys' },
    home: { env: 'CLAUDE_CONFIG_DIR' }
  },
  codex: {
    provider: 'OpenAI',
    status: { args: ['login', 'status'], parse: codexStatus },
    // The browser flow answers on localhost:1455 of the server, which another machine cannot reach.
    signin: { remote: ['login', '--device-auth'], local: ['login'] }, flow: 'code',
    signout: ['logout'],
    links: [{ host: 'auth.openai.com' }, { host: 'chatgpt.com' }],
    code: /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/,
    home: { env: 'CODEX_HOME' }
  },
  antigravity: {
    provider: 'Google',
    status: { args: ['login', '--status'], parse: antigravityStatus },
    signin: { remote: ['login', '--no-browser'], local: ['login'] }, flow: 'paste',
    signout: ['logout'],
    links: [{ host: 'accounts.google.com' }, { host: 'antigravity.google' }],
    // GEMINI_API_KEY alone has no effect: the model provider has to say "gemini" too, here for
    // the session only and not in the user's settings file.
    apiKey: { env: 'GEMINI_API_KEY', page: 'https://aistudio.google.com/apikey', settings: { modelProvider: 'gemini' } }
  },
  gemini: {
    provider: 'Google',
    signin: { remote: [], local: [] }, flow: 'inside', inside: '/auth', signout: null,
    links: [{ host: 'accounts.google.com' }],
    apiKey: { env: 'GEMINI_API_KEY', page: 'https://aistudio.google.com/apikey' }
  },
  opencode: { provider: 'OpenCode', signin: { remote: [], local: [] }, flow: 'inside', inside: '/connect', signout: null, links: [] },
  copilot: {
    provider: 'GitHub',
    signin: { remote: ['login', '--device-code'], local: ['login', '--web-flow'] }, flow: 'code', inside: '/logout', signout: null,
    // github.com holds everybody's pages: only its sign-in ones count.
    links: [{ host: 'github.com', path: /^\/login\/(device|oauth\/authorize)\/?$/ }],
    code: /^[A-Z0-9]{4}-[A-Z0-9]{4}$/
  },
  // Sign-in is /auth and sign-out /logout, both inside the program (no CLI subcommand). An API
  // key needs OPENAI_API_KEY together with OPENAI_BASE_URL and OPENAI_MODEL, which the one-key
  // store does not capture, so no key is offered here. Sources: docs/research/agent-auth.md.
  qwen: {
    provider: 'Qwen',
    check: qwenCheck,
    signin: { remote: [], local: [] }, flow: 'inside', inside: '/auth', signout: null,
    links: [{ host: 'chat.qwen.ai' }],
    home: { env: 'QWEN_HOME' }
  },
  kiro: {
    provider: 'AWS',
    status: { args: ['whoami'], parse: kiroStatus },
    signin: { remote: ['login', '--use-device-flow'], local: ['login'] }, flow: 'code',
    signout: ['logout'],
    links: [{ host: 'app.kiro.dev' }],
    code: /^[A-Z0-9]{4}-[A-Z0-9]{4}$/
  },
  pi: {
    provider: 'Pi',
    file: (env, home) => P.join(env.PI_CODING_AGENT_DIR || P.join(home, '.pi', 'agent'), 'auth.json'),
    signin: { remote: [], local: [] }, flow: 'inside', inside: '/login', signout: null, links: [],
    home: { env: 'PI_CODING_AGENT_DIR' }
  }
};

// `text` as a sign-in address of this agent, or null. Strict on purpose: https, one of the hosts
// above exactly, no port, no user name. An address that fails is not offered as a link; it is
// still on the terminal's screen, where the user can judge it.
function signInUrl(entry, text) {
  let url;
  try { url = new URL(text); } catch (e) { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || text.length > 4096) return null;
  return entry.links.some((l) => l.host === url.hostname && (!l.path || l.path.test(url.pathname))) ? url.href : null;
}

// The screen as the program wrote it: a line that fills the terminal's width goes on in the next
// one, when that holds a single word (the rest of a long address).
function unwrap(text, cols) {
  const out = [];
  let open = false;
  for (const line of String(text).split('\n')) {
    const word = line.trimEnd();
    if (open && word && !/\s/.test(word)) out[out.length - 1] += word;
    else out.push(line);
    open = cols > 0 && line.length >= cols;
  }
  return out;
}

// What a sign-in's terminal shows: { url, code } with null for what is not there.
function readScreen(entry, text, cols) {
  let url = null, code = null;
  for (const line of unwrap(text, cols)) {
    for (const m of line.matchAll(/https:\/\/[^\s"'<>\\^`{|}]+/g)) url = signInUrl(entry, m[0].replace(/[.,;:)\]]+$/, '')) || url;
    if (entry.code) for (const word of line.split(/[\s"'()]+/)) if (entry.code.test(word)) code = word;
  }
  return { url, code: url ? code : null };
}

module.exports = { CATALOG, signInUrl, readScreen };
