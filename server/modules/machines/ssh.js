'use strict';
/*
 * The system's `ssh`, as machines added by their SSH address need it (docs/machines.md, "By SSH").
 * ghostdev never sees a key or a password: BatchMode makes ssh fail where it would ask, and
 * what it says is turned into a reason here. Host keys are checked by ssh against the user's own
 * known_hosts; the only thing ever added there is the one key the user has accepted.
 *
 * What the user typed is checked by shape and passed as separate arguments after "--". What
 * runs on the other side is a fixed text: nothing from the user or the network is part of it.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { run, whichSync, cleanEnv, envGet } = require('../../lib/exec');

const USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HOST = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9_])?$/;

// "user@host:port", "host", "user@[::1]:22", with or without ssh:// -> { user, host, port } or
// null. A host may be a name of ~/.ssh/config. user '' and port 0: as ssh decides.
function parseTarget(text) {
  const m = /^(?:ssh:\/\/)?(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:@\s/]+)(?::(\d{1,5}))?\/?$/.exec(typeof text === 'string' ? text.trim() : '');
  if (!m) return null;
  const user = m[1] || '', port = m[3] === undefined ? 0 : Number(m[3]);
  const v6 = m[2].startsWith('[');
  const host = v6 ? m[2].slice(1, -1) : m[2];
  if ((user && !USER.test(user)) || (v6 ? !net.isIPv6(host) || host.includes('%') : !HOST.test(host))) return null;
  if (m[3] !== undefined && (port < 1 || port > 65535)) return null;
  return { user, host, port };
}
const bracket = (host) => (host.includes(':') ? `[${host}]` : host);
const showTarget = ({ user, host, port }) => `${user ? `${user}@` : ''}${bracket(host)}${port ? `:${port}` : ''}`;

const OPTIONS = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'LogLevel=ERROR', 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=3',
  // One connection of our own, whatever the user's configuration shares, runs or starts.
  'ControlMaster=no', 'ControlPath=none', 'PermitLocalCommand=no', 'RemoteCommand=none', 'UpdateHostKeys=no'];
const whom = ({ user, port }) => [...(port ? ['-p', String(port)] : []), ...(user ? ['-l', user] : [])];

// forward: { local, remote } ports, both on loopback. command: a text of ours, for the login
// shell there: `sh -c '...'`, without a single quote or a backslash inside.
function sshArgs(target, command, { forward = null } = {}) {
  if (/['\\\n!]/.test(command)) throw new Error('a remote command cannot have quotes, backslashes or lines');
  return ['-T', '-a', '-x', ...OPTIONS.flatMap((o) => ['-o', o]),
    ...(forward ? ['-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${forward.local}:127.0.0.1:${forward.remote}`] : ['-o', 'ClearAllForwardings=yes']),
    ...whom(target), '--', target.host, `sh -c '${command}'`];
}

// The last thing ssh said, for a person to read.
const lastLine = (text) => (String(text).split('\n').map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ').trim()).filter(Boolean).pop() || '').slice(0, 300);

// Why ssh ended without reaching a shell: [kind, reason]. "attention" is for the user to solve,
// "offline" may pass by itself.
function explainSsh(stderr, code) {
  const said = String(stderr);
  const is = (re) => re.test(said);
  if (is(/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed|REVOKED HOST KEY/i)) return ['attention', 'hostkeyChanged'];
  if (is(/host key is known for|Host key verification failed/i)) return ['attention', 'hostkey'];
  if (is(/Bad configuration option|Bad owner or permissions|terminating, \d+ bad configuration/i)) return ['attention', 'config'];
  if (is(/Permission denied|Too many authentication failures|No more authentication methods/i)) return ['attention', 'auth'];
  if (is(/Could not resolve hostname/i)) return ['offline', 'name'];
  if (is(/local forwarding|cannot listen to port|Address already in use/i)) return ['offline', 'forward'];
  if (is(/timed out|timeout/i)) return ['offline', 'timeout'];
  return code === 255 || code === null ? ['offline', 'unreachable'] : ['attention', 'shell'];
}

// env: the server's. C locale: the reasons above are read from what ssh says.
function createSsh(env) {
  const find = (name) => whichSync(name, envGet(env, 'PATH'));
  const childEnv = () => Object.assign(cleanEnv(env), { LC_ALL: 'C' });

  function start(target, command, options) {
    const file = find('ssh');
    if (!file) return null;
    return spawn(file, sshArgs(target, command, options), { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  }

  // What ssh makes of the address with the user's configuration (`ssh -G` connects to nothing).
  async function resolve(target) {
    const { stdout, code, stderr } = await run(find('ssh'), ['-G', ...whom(target), '--', target.host], { env: { LC_ALL: 'C' }, baseEnv: env, timeout: 10000 });
    if (code !== 0) throw Object.assign(new Error(lastLine(stderr)), { reason: 'config' });
    const said = new Map();
    for (const line of stdout.split('\n')) { const at = line.indexOf(' '); if (at > 0 && !said.has(line.slice(0, at).toLowerCase())) said.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()); }
    const none = (v) => !v || v === 'none';
    return { host: said.get('hostname') || target.host, port: Number(said.get('port')) || 22, alias: none(said.get('hostkeyalias')) ? '' : said.get('hostkeyalias'),
      jumps: !none(said.get('proxyjump')) || !none(said.get('proxycommand')), hash: said.get('hashknownhosts') === 'yes', file: knownHosts(said.get('userknownhostsfile')) };
  }
  // The first of the user's files. ssh goes by the home in the user database, not by $HOME.
  function knownHosts(listed = '') {
    const home = os.userInfo().homedir;
    const usual = P.join(home, '.ssh', 'known_hosts');
    if (process.platform === 'win32') return usual; // the list is split at spaces, which paths have there
    const first = listed.split(' ')[0].replace(/^~(?=\/)/, home);
    return first === 'none' || first === '/dev/null' ? '' : P.isAbsolute(first) ? first : usual;
  }

  // The key the machine shows to anybody who asks: { host, type, fingerprint, file, line }.
  // Whether it is the right one is for the user to say. Throws { reason } where it cannot ask.
  async function hostKey(target) {
    const no = (reason, message = reason) => Object.assign(new Error(message), { reason });
    const at = await resolve(target);
    // ssh-keyscan goes straight to the address, which is not how ssh would get there.
    if (at.jumps) throw no('hostkeyJump');
    const scanner = find('ssh-keyscan');
    if (!scanner || !at.file || !(HOST.test(at.host) || net.isIPv6(at.host)) || (at.alias && !HOST.test(at.alias))) throw no('hostkeyManual');
    const { stdout } = await run(scanner, ['-T', '8', '-p', String(at.port), '-t', 'ed25519,ecdsa,rsa', '--', at.host], { env: { LC_ALL: 'C' }, baseEnv: env, timeout: 30000 });
    const keys = stdout.split('\n').map((l) => /^\S+ (ssh-ed25519|ecdsa-sha2-nistp\d+|ssh-rsa) ([A-Za-z0-9+/]+={0,2})$/.exec(l.trim())).filter(Boolean);
    const best = ['ssh-ed25519', 'ecdsa', 'ssh-rsa'].map((type) => keys.find((k) => k[1].startsWith(type))).find(Boolean);
    if (!best) throw no('hostkeyManual');
    const [, type, blob] = best;
    const name = at.alias || (at.port === 22 ? at.host.toLowerCase() : `[${at.host.toLowerCase()}]:${at.port}`);
    return { host: `${at.host}${at.port === 22 ? '' : ` (${at.port})`}`, type, file: at.file, line: `${at.hash ? hashed(name) : name} ${type} ${blob}`,
      // As ssh and ssh-keygen -l print it.
      fingerprint: `SHA256:${crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}` };
  }
  function hashed(name) {
    const salt = crypto.randomBytes(20);
    return `|1|${salt.toString('base64')}|${crypto.createHmac('sha1', salt).update(name).digest('base64')}`;
  }

  // Adds one line; what is there stays as it is.
  function trust({ file, line }) {
    fs.mkdirSync(P.dirname(file), { recursive: true, mode: 0o700 });
    let before = '';
    try { before = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.appendFileSync(file, `${before && !before.endsWith('\n') ? '\n' : ''}${line}\n`, { mode: 0o600 });
  }

  return { start, hostKey, trust };
}

module.exports = { createSsh, parseTarget, showTarget, sshArgs, explainSsh, lastLine };
