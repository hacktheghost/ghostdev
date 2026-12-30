'use strict';
// What the drivers share. A driver answers run(target, statements, options) -> one result per
// statement: { columns: [{ name, type, num }], rows, truncated, changes }.
//   options: write, rows, bytes, cell (0: whole cells), timeoutMs, signal
// A cell is null, a string, a number, { text, size } (cut) or { blob: hex, size }.
const { spawn } = require('child_process');
const { cleanEnv, killTree, spawnPlan } = require('../../lib/exec');

// kind: sql, auth, connect, tls, timeout, tooLarge, readOnly, oneStatement, noRows, empty, attach, cancelled, engine
class DbError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}
const timedOut = (ms) => new DbError('timeout', `the statement was stopped after ${Math.round(ms / 100) / 10} seconds`);
const cancelled = () => new DbError('cancelled', 'cancelled');
const ONE = 'one statement at a time';

const BLOB_SHOWN = 32;
function textCell(text, max) {
  if (!max || text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return { text: text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max), size: text.length };
}
const blobCell = (bytes, max) => ({ blob: Buffer.from(bytes.buffer, bytes.byteOffset, max ? Math.min(BLOB_SHOWN, bytes.length) : bytes.length).toString('hex'), size: bytes.length });

// Runs a program with `input` -> { code, out, err, full }. Ended, with everything it started, when
// the time is up or the caller gives up. `full`: it was stopped because it printed `bytes`.
function runProgram(file, args, { input = '', env = {}, baseEnv = process.env, cwd, bytes, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(cancelled());
    let child;
    try {
      const plan = spawnPlan(file, args);
      child = spawn(plan.file, plan.args, Object.assign({ cwd, env: cleanEnv(Object.assign({}, baseEnv, env)), stdio: 'pipe' },
        process.platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    } catch (e) { return reject(new DbError('engine', e.message)); }
    const out = [], err = [];
    let size = 0, errSize = 0, failure = null, full = false;
    const stop = (e) => { if (failure || full) return; if (e) failure = e; else full = true; killTree(child); };
    const timer = setTimeout(() => stop(timedOut(timeoutMs)), timeoutMs);
    const giveUp = () => stop(cancelled());
    if (signal) signal.addEventListener('abort', giveUp, { once: true });
    const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', giveUp); };
    child.stdout.on('data', (c) => { if (full) return; size += c.length; out.push(c); if (size > bytes) stop(null); });
    child.stderr.on('data', (c) => { if (errSize < 16384) { errSize += c.length; err.push(c); } });
    child.on('error', (e) => { done(); reject(new DbError('engine', e.message)); });
    child.on('close', (code) => {
      done();
      if (failure) return reject(failure);
      resolve({ code, full, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    });
    child.stdin.on('error', () => {}); // it may end without reading
    child.stdin.end(input);
  });
}

module.exports = { DbError, timedOut, cancelled, ONE, textCell, blobCell, runProgram };
