'use strict';
/*
 * The way to one machine added by its SSH address. One ssh connection does everything: it looks
 * for Node and tmux there, starts the server of ghostdev's copy (ssh-remote.js) and carries a
 * port of this computer's loopback to that server's. While it lives the machine is reached as a
 * paired one is, by link.js; when it ends it is made again, waiting longer each time.
 *
 *   state       reason
 *   connecting
 *   up
 *   offline     name, timeout, unreachable, forward, lost       tried again by itself, 1 to 60 s apart
 *   attention   hostkey, hostkeyChanged, auth, config, noSsh, shell, node, nodeOld, tmux, script,
 *               push, start, tunnel                             the user has something to do; every 5 min
 */
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const S = require('./shared');
const { explainSsh, lastLine } = require('./ssh');
const { bundle } = require('./ssh-bundle');
const { createLink } = require('./link');

const TIMING = { first: 1000, longest: 60 * 1000, slow: 5 * 60 * 1000, steady: 30 * 1000, answer: 60 * 1000, push: 5 * 60 * 1000, heal: 4000 };
const STEPS = ['reach', 'hostkey', 'signin', 'node', 'tmux', 'server', 'tunnel'];

// ssh gives a command a short PATH, without what nvm and its like add to an interactive shell.
const FIND_NODE = 'N=; O=missing; for n in "$(command -v node)" /usr/local/bin/node /opt/homebrew/bin/node "$HOME"/.local/bin/node "$HOME"/.volta/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME"/.local/opt/*/bin/node; do ' +
  '[ -x "$n" ] || continue; v=$("$n" -p process.versions.node </dev/null 2>/dev/null) || continue; if [ "${v%%.*}" -ge 20 ] 2>/dev/null; then N=$n; break; fi; O=$v; done; ' +
  'if [ -z "$N" ]; then echo "gd1 node $O"; exit 0; fi; ';
const APP = '"$HOME"/.ghostdev/remote/app';
const INSTALL = `${FIND_NODE}exec "$N" -`;
// mine: the bundle to run; any: run what is there, whichever it is. uid is ours, [\w-] only.
const startCommand = (mine, uid, any) => `echo gd1 hello; ${FIND_NODE}echo "gd1 nodeok $v"; PATH="$(dirname "$N"):$PATH:/usr/local/bin:/opt/homebrew/bin"; export PATH; ` +
  'for t in tmux script stty; do command -v $t >/dev/null 2>&1 || { echo "gd1 lacks $t"; exit 0; }; done; echo "gd1 tmuxok $(tmux -V </dev/null)"; ' +
  `I=; V=; [ -f ${APP}/ready ] && read -r I V < ${APP}/ready; K=0; for f in "$HOME"/.ghostdev/remote/state/machines/ssh/*.json; do case "$f" in */${uid}.json) ;; *) [ -f "$f" ] && K=1;; esac; done; ` +
  (any ? '' : `if [ "$I" = ${mine} ]; then :; else echo "gd1 copy $K \${V:-none}"; exit 0; fi; `) +
  `exec "$N" ${APP}/server/modules/machines/ssh-remote.js up`;

function newer(a, b) {
  const parts = (v) => String(v).split('.').map((n) => parseInt(n, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const answers = (port, host) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/api/healthz', headers: { Host: host }, agent: false, timeout: 8000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('timeout', () => req.destroy()).on('error', () => resolve(false));
});

// target: { user, host, port }. identity: { uid, name, token }: how this ghostdev shows itself
// there. listener(): something of status() changed.
function createTunnel({ ssh, target, identity, port = 0, timing: given = {} }) {
  const timing = Object.assign({}, TIMING, given);
  let status = { state: 'connecting', reason: '', detail: '', since: Date.now() };
  let steps = fresh(), listener = () => {};
  let child = null, timer = null, attempt = 0, wait = 0, upSince = 0, stopped = false;
  let remote = port || 20000 + crypto.randomInt(12000); // below the ports systems hand out themselves
  let place = null; // { address, host }

  function fresh() { return Object.fromEntries(STEPS.map((s) => [s, { state: 'waiting', detail: '' }])); }
  const tell = () => { if (!stopped) listener(); };
  function step(name, state, detail = '') {
    // What comes after a step that ran has passed the ones before it.
    if (state !== 'waiting') for (const s of STEPS.slice(0, STEPS.indexOf(name))) if (steps[s].state !== 'done') steps[s] = { state: 'done', detail: steps[s].detail };
    steps[name] = { state, detail };
    tell();
  }
  function set(state, reason = '', detail = '') {
    if (stopped) return;
    status = { state, reason, detail, since: status.state === state && status.reason === reason ? status.since : Date.now() };
    listener();
  }
  function end() {
    const old = child;
    child = null;
    place = null;
    if (!old) return;
    old.stdin.destroy();
    old.kill();
    const hard = setTimeout(() => old.kill('SIGKILL'), 2000);
    old.on('close', () => clearTimeout(hard));
  }
  const WHERE = { hostkey: 'hostkey', hostkeyChanged: 'hostkey', auth: 'signin', shell: 'node', node: 'node', nodeOld: 'node', tmux: 'tmux', script: 'tmux', push: 'server', start: 'server', forward: 'tunnel', tunnel: 'tunnel' };
  function lost(state, reason, detail = '') {
    attempt += 1;
    end();
    if (stopped) return;
    if (reason !== 'lost') step(WHERE[reason] || 'reach', 'failed', detail);
    if (upSince && Date.now() - upSince > timing.steady) wait = 0;
    upSince = 0;
    set(state, reason, detail);
    wait = Math.min(timing.longest, wait ? wait * 2 : timing.first);
    clearTimeout(timer);
    timer = setTimeout(run, (state === 'attention' ? Math.max(wait, timing.slow) : wait) * (0.85 + Math.random() * 0.3));
    timer.unref();
  }

  async function run() {
    clearTimeout(timer);
    if (stopped) return;
    const mine = ++attempt;
    end();
    steps = fresh();
    steps.reach.state = 'running';
    if (status.state !== 'offline') set('connecting'); else tell();
    try { await connect(mine, {}); } catch (e) { if (mine === attempt) lost(e.state || 'offline', e.reason || 'unreachable', e.detail || (e.reason ? '' : String(e.message).slice(0, 300))); }
  }
  const no = (state, reason, detail = '') => Object.assign(new Error(reason), { state, reason, detail });

  // One ssh with `command`: line(what, rest) for each thing it says. Resolves when line()
  // answers something, rejects when it ends without. The process lives on in `child`.
  function talk(mine, command, { forward, input, close = false, line, limit = timing.answer }) {
    return new Promise((resolve, reject) => {
      if (mine !== attempt || stopped) { reject(no('offline', 'lost')); return; }
      const proc = ssh.start(target, command, { forward });
      if (!proc) { reject(no('attention', 'noSsh')); return; }
      end();
      child = proc;
      let out = '', err = '', hello = false, settled = false;
      const done = (fn, value) => { if (settled) return; settled = true; clearTimeout(timeout); fn(value); };
      const timeout = setTimeout(() => { done(reject, no('offline', 'timeout')); if (child === proc) end(); }, limit);
      proc.stdin.on('error', () => {});
      if (close) proc.stdin.end(input); else proc.stdin.write(input);
      proc.stderr.setEncoding('utf8').on('data', (t) => { err = (err + t).slice(-8000); });
      proc.stdout.setEncoding('utf8').on('data', (t) => {
        if (settled) return; // nothing more is expected; read, so that it does not fill up
        out = (out + t).slice(-64 * 1024);
        for (let at; (at = out.indexOf('\n')) >= 0 && !settled;) {
          // Whatever a login script prints there is not for us.
          const m = /^gd1 (\w+) ?(.*)$/.exec(out.slice(0, at).replace(/\r$/, ''));
          out = out.slice(at + 1);
          if (!m) continue;
          hello = true;
          try { const answer = line(m[1], m[2]); if (answer) done(resolve, answer); } catch (e) { done(reject, e); }
        }
      });
      proc.on('error', (e) => done(reject, no('attention', 'noSsh', e.message)));
      proc.on('close', (code) => {
        if (!settled) {
          // Only what ssh itself said counts here: 255 is its own code, others are the command's.
          const [state, reason] = hello && code !== 255 ? ['attention', 'start'] : explainSsh(err, code);
          done(reject, no(state, reason, lastLine(err)));
        } else if (child === proc && mine === attempt && place) lost('offline', 'lost', lastLine(err));
      });
    });
  }

  function heard(what, rest) {
    if (what === 'hello') step('node', 'running');
    else if (what === 'node') throw rest === 'missing' ? no('attention', 'node') : no('attention', 'nodeOld', rest.slice(0, 40));
    else if (what === 'nodeok') { step('node', 'done', rest.slice(0, 40)); step('tmux', 'running'); }
    else if (what === 'lacks') throw no('attention', rest === 'tmux' ? 'tmux' : 'script');
    else if (what === 'tmuxok') { step('tmux', 'done', rest.replace(/^tmux /, '').slice(0, 40)); step('server', 'running'); }
    else if (what === 'failed') { let said = {}; try { said = JSON.parse(rest); } catch (e) { /* cut */ } throw no('attention', 'start', lastLine(said.message || '')); }
  }

  async function connect(mine, { any = false, pushed = false, moved = 0 }) {
    const own = bundle();
    const local = await freePort();
    const order = JSON.stringify({ uid: identity.uid, name: identity.name, hash: S.sha(identity.token).toString('hex'), port: remote });
    const found = await talk(mine, startCommand(own.id, identity.uid, any), { forward: { local, remote }, input: `${order}\n`,
      line(what, rest) {
        if (what === 'copy') { const [others, version] = rest.split(' '); return { copy: true, others: others === '1', version: version === 'none' ? '' : version }; }
        if (what === 'up') return { up: JSON.parse(rest) };
        return heard(what, rest);
      } });
    if (mine !== attempt) return;
    if (found.copy) {
      // A newer one stays, and so does one of the same version that somebody else put there:
      // two homes must not take turns at replacing it.
      const keep = found.version && (newer(found.version, own.version) || (found.others && !newer(own.version, found.version)));
      if (keep) { await connect(mine, { any: true, pushed, moved }); return; }
      if (pushed) throw no('attention', 'push');
      step('server', 'running', own.version);
      const sent = await talk(mine, INSTALL, { input: own.installer, close: true, limit: timing.push, line: (what, rest) => (what === 'pushed' ? { ok: rest === own.id } : heard(what, rest)) })
        .catch((e) => { throw e.reason === 'start' ? no('attention', 'push', e.detail) : e; });
      if (!sent.ok) throw no('attention', 'push');
      await connect(mine, { any, pushed: true, moved });
      return;
    }
    const { port: at, version = '' } = found.up;
    if (!Number.isInteger(at) || at < 1024 || at > 65535) throw no('attention', 'start');
    if (at !== remote) { // it listens at another port than this tunnel leads to
      remote = at;
      if (moved >= 3) throw no('offline', 'forward');
      await connect(mine, { any, pushed, moved: moved + 1 });
      return;
    }
    step('server', 'done', String(version).slice(0, 40));
    step('tunnel', 'running');
    if (!await answers(local, `127.0.0.1:${at}`)) { if (mine === attempt && child) throw no('attention', 'tunnel'); throw no('offline', 'lost'); }
    if (mine !== attempt || !child || child.exitCode !== null || child.signalCode !== null) throw no('offline', 'lost');
    place = { address: `http://127.0.0.1:${local}`, host: `127.0.0.1:${at}` };
    upSince = Date.now();
    step('tunnel', 'done');
    set('up');
  }

  return {
    status: () => Object.assign({}, status),
    steps: () => STEPS.map((name) => Object.assign({ name }, steps[name])),
    place: () => place,
    port: () => remote,
    listen(fn) { listener = fn; },
    start: run,
    retry() { wait = 0; if (status.state !== 'up') { status.state = 'connecting'; run(); } },
    // What it leads to does not answer: look at it again.
    renew: () => lost('offline', 'lost'),
    stop() { stopped = true; attempt += 1; clearTimeout(timer); end(); }
  };
}

// A link (link.js) over a tunnel: the same object, whatever becomes of the tunnel.
function createSshLink({ machine, tunnel, fail, onState, onEvent, timing = {} }) {
  let inner = null, heal = null, stopped = false, before = '';
  const heals = Object.assign({}, TIMING, timing).heal;

  function follow() {
    if (stopped) return;
    const place = tunnel.place();
    if (inner && (!place || inner.address !== place.address)) { clearTimeout(heal); inner.stop(); inner = null; }
    if (place && !inner) {
      inner = createLink({ machine: () => Object.assign({}, machine(), place), fail, onEvent, timing, onState: () => { check(); say(); } });
      inner.address = place.address;
      inner.start();
    }
    say();
  }
  // The tunnel stands and the server behind it does not: only a new start over ssh helps.
  function check() {
    clearTimeout(heal);
    if (!inner || !['offline', 'refused', 'blocked'].includes(inner.status().state)) return;
    heal = setTimeout(() => { if (!stopped && inner && ['offline', 'refused', 'blocked'].includes(inner.status().state)) tunnel.renew(); }, heals);
    heal.unref();
  }
  function status() {
    if (inner) return inner.status();
    const s = tunnel.status();
    return { state: s.state === 'up' ? 'connecting' : s.state, reason: s.reason, detail: s.detail, since: s.since };
  }
  function say() {
    const { state, reason } = status();
    if (`${state} ${reason}` === before) return;
    before = `${state} ${reason}`;
    onState();
  }
  function need() {
    if (inner) return inner;
    const { state, reason } = status(), { name } = machine();
    throw fail(503, `${name} is not connected`, 'machine.offline', { name, state, reason });
  }
  tunnel.listen(follow);
  return {
    status, place: tunnel.place,
    start: () => (tunnel.place() ? follow() : tunnel.start()),
    call: (...args) => need().call(...args),
    terminal: async (...args) => need().terminal(...args),
    wake() { if (inner) inner.wake(); },
    sleep() { if (inner) inner.sleep(); }, // the tunnel stays: it costs nothing, and making it may ask for a touch of a key
    retry() { if (inner) inner.retry(); else tunnel.retry(); },
    stop() { stopped = true; clearTimeout(heal); if (inner) inner.stop(); tunnel.stop(); }
  };
}

module.exports = { createTunnel, createSshLink, STEPS, startCommand, INSTALL, newer };
