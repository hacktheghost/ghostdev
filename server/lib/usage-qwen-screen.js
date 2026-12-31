'use strict';
// The plan usage of a Qwen Subscription, from the one place Qwen Code shows it: the "Usage" tab
// of its own /usage screen (docs/research/qwen-usage.md). The CLI asks its service; ghostdev
// starts it in a terminal of its own, opens that screen, reads two lines and ends it. No prompt
// is sent, so no model is called, and the account's address on the screen is not kept.
const fs = require('fs');
const os = require('os');
const P = require('path');
const { sleep } = require('./util');
const { CATALOG } = require('./account-catalog');
const { createTmux } = require('./tmux');
const { createShellRegistry, interactiveArgv, shellEnv } = require('./shells');
const { typedLine } = require('./accounts');
const { PROBE_PREFIX } = require('./terminal');

const SESSION = `${PROBE_PREFIX}qwen-usage`;
const TIMEOUT_MS = 25000;
const STEP_MS = 250;
const RETAB_MS = 4000;
const DAY_MS = 86400000;
// Nothing of the user's setup runs (hooks, extensions, MCP servers), and no conversation is kept.
const ARGS = ['--safe-mode', '--chat-recording=false', '-i', '/usage'];
// English labels, and dates in one format and zone. The update check would install a new version
// in the background, which must not be cut off when the terminal closes seconds later.
const ENV = { QWEN_CODE_LANG: 'en', LC_ALL: 'en_US.UTF-8', TZ: 'UTC', QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true' };
// Git Bash turns an argument that looks like a POSIX path into a Windows one for a Windows program:
// "/usage" would reach the CLI as "C:/Program Files/Git/usage", a prompt for the model.
const NO_PATH_CONVERSION = { MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' };

// "1/6/2027, 1:34:17 AM" (UTC) -> epoch seconds or null. Windows writes dates the way the system
// is set, whatever the environment says: the order of day and month is the one that puts a
// weekly reset within the days ahead. Anything else is no reset.
function parseResetDate(text, now = Date.now()) {
  const m = /^(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})\.?,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?/i.exec(String(text).trim());
  if (!m) return null;
  const [a, b, c, h, min, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] || 0));
  const hour = m[7] ? (h % 12) + (/^p/i.test(m[7]) ? 12 : 0) : h;
  for (const [y, mo, d] of [[c, a, b], [c, b, a], [a, b, c]]) {
    const ms = Date.UTC(y, mo - 1, d, hour, min, s);
    const back = new Date(ms);
    if (y >= 2000 && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d && ms > now - DAY_MS && ms < now + 9 * DAY_MS) return Math.floor(ms / 1000);
  }
  return null;
}

// The screen -> { at: 'none' }      no dialog yet
//               { at: 'closed' }    the dialog has no Usage tab: not a subscription
//               { at: 'other' }     another tab is open
//               { at: 'loading' }
//               { at: 'usage', pct, resetsAt, estimated, plan }   pct null: the service did not answer
function readUsageScreen(text, now = Date.now()) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/[│┃|]/g, ' ').trim());
  const value = (label) => {
    const line = lines.find((l) => l.startsWith(label + ':'));
    return line === undefined ? null : line.slice(label.length + 1).trim();
  };
  if (!lines.some((l) => /^Session\s.*\bActivity\s+Efficiency\b/.test(l))) return { at: 'none' };
  if (!lines.some((l) => /^Session\s+Usage\s+Activity\b/.test(l))) return { at: 'closed' };
  const left = value('Remaining credits');
  if (left === null) return { at: lines.some((l) => /^Loading\.\.\.$/.test(l)) ? 'loading' : 'other' };
  const percent = /^(\d{1,3})%$/.exec(left);
  const pct = /^Credits exhausted$/i.test(left) ? 100 : percent && Number(percent[1]) <= 100 ? 100 - Number(percent[1]) : null;
  const estimated = value('Weekly reset') === null;
  const plan = value('Subscription plan');
  return { at: 'usage', pct, resetsAt: parseResetDate(value(estimated ? 'Estimated weekly reset' : 'Weekly reset') || '', now), estimated, plan: plan && plan !== '-' ? plan.slice(0, 40) : null };
}

// A tmux server of its own, without the user's configuration: a server that only a probe started
// would make the sessions a reboot took look closed by hand (restore.js), and plugins of a
// ~/.tmux.conf have no business in it.
function probeTmux(cfg) {
  const base = cfg.tmuxSocket && cfg.tmuxSocket !== 'default' ? cfg.tmuxSocket : 'gd';
  return createTmux(Object.assign({}, cfg, { tmuxSocket: `${base}-probe`, tmuxArgs: ['-f', '/dev/null'] }));
}

// read() -> { pct, resetsAt, estimated, plan }, or null when there is no plan usage to read.
// Throws when there should have been.
function createQwenScreen({ cfg, agents, resolvePath, terminal, homeEnv = () => ({}), platform = process.platform, now = Date.now,
  timeoutMs = TIMEOUT_MS, stepMs = STEP_MS, retabMs = RETAB_MS, shells = createShellRegistry({ env: cfg.env, resolvePath }) }) {
  const cwd = P.join(cfg.stateDir, 'run', 'qwen-usage'); // the CLI files its records per folder

  async function start(file, extra) {
    if (platform === 'win32') {
      const shell = (await shells()).default;
      await terminal.newSession(SESSION, interactiveArgv(shell), { cwd, env: Object.assign(shellEnv(shell), NO_PATH_CONVERSION, ENV, extra) });
      await sleep(400); // let the shell draw its prompt
      await terminal.send({ s: SESSION, text: typedLine(shell, file, ARGS), enter: true });
      return;
    }
    const vars = Object.entries(Object.assign({ PATH: await resolvePath() }, ENV, extra)).map(([k, v]) => `${k}=${v}`);
    await terminal.newSession(SESSION, ['env', ...vars, file, ...ARGS], { cwd });
  }

  async function read() {
    if (cfg.canLaunch === false) return null;
    const file = await agents.locate('qwen');
    if (!file) return null;
    const extra = homeEnv();
    const signin = await CATALOG.qwen.check(Object.assign({}, cfg.env, extra), cfg.env.HOME || os.homedir());
    if (signin.state !== 'in' || signin.method !== 'qwen-subscription') return null;
    await fs.promises.mkdir(cwd, { recursive: true, mode: 0o700 });
    const close = () => terminal.kill(SESSION).catch(() => {});
    await close(); // left by a server that ended in the middle
    try {
      await start(file, extra);
      const until = Date.now() + timeoutMs;
      let tabbed = 0, seen = 'none';
      while (Date.now() < until) {
        await sleep(stepMs);
        const shown = await terminal.peek(SESSION, 200).catch((e) => {
          if (e.status === 404) throw new Error('Qwen Code ended before its usage screen opened');
          throw e;
        });
        const screen = readUsageScreen(shown.text, now());
        seen = screen.at;
        if (seen === 'closed') return null;
        if (seen === 'usage') {
          if (screen.pct === null) throw new Error('Qwen Code could not get the plan usage');
          return { pct: screen.pct, resetsAt: screen.resetsAt, estimated: screen.estimated, plan: screen.plan };
        }
        // Usage is the tab after the first. Not pressed twice in a row: that would pass it.
        if (seen === 'other' && Date.now() - tabbed > retabMs) {
          tabbed = Date.now();
          await terminal.send({ s: SESSION, keys: ['Tab'] });
        }
      }
      throw new Error(`the usage screen of Qwen Code did not open (${seen})`);
    } finally { await close(); }
  }
  return { read };
}

module.exports = { createQwenScreen, readUsageScreen, parseResetDate, probeTmux, SESSION };
