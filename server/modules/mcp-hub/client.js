'use strict';
// One connection to an MCP server: a program of this machine over its standard input and output,
// or an address (streamable HTTP). Only what the hub needs: initialize, tools/list, tools/call.
const { spawn } = require('child_process');
const { contained, spawnPlan, whichSync, envGet } = require('../../lib/exec');

const PROTOCOL = '2025-06-18';
const MAX_MESSAGE = 8 * 1024 * 1024;
const START_MS = 30 * 1000;
const CLIENT = { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'ghostdev', version: '3' } };

class McpError extends Error {}
const say = (error) => String((error && error.message) || 'error').slice(0, 500);

// How a server's program is started. On Windows a bare name such as `npx` is a batch file
// (npx.cmd), which only cmd.exe runs: it is looked up the way a shell would and handed to it.
// A server is often behind such a launcher, and ending that alone leaves it running: with the
// session host at hand everything it started ends with it (lib/exec.js).
function startPlan({ command, args = [], env = process.env }, { platform = process.platform, isFile, host } = {}) {
  let file = command;
  if (platform === 'win32') {
    file = whichSync(command, envGet(env, 'PATH'), Object.assign({ platform, pathExt: envGet(env, 'PATHEXT') }, isFile && { isFile })) || command;
  }
  const plan = spawnPlan(file, args, { platform, comspec: envGet(env, 'ComSpec') });
  return contained(plan, Object.assign({ env, platform }, isFile && { isFile }, host !== undefined && { host }));
}

function overStdio({ command, args, env, cwd }, onClose) {
  const plan = startPlan({ command, args, env });
  const child = spawn(plan.file, plan.args, Object.assign({ cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }, plan.options));
  const waiting = new Map();
  let buffer = [], size = 0, next = 0, closed = false;
  const end = (why) => {
    if (closed) return;
    closed = true;
    for (const w of waiting.values()) w.reject(new McpError(why));
    waiting.clear();
    child.kill();
    const hard = setTimeout(() => child.kill('SIGKILL'), 3000);
    hard.unref();
    child.once('exit', () => clearTimeout(hard));
    onClose();
  };
  child.on('error', (e) => end(`it could not be started (${e.code || 'error'})`));
  child.on('exit', () => end('its program ended'));
  child.stdin.on('error', () => {});
  const write = (message) => child.stdin.write(`${JSON.stringify(Object.assign({ jsonrpc: '2.0' }, message))}\n`);
  function read(text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; } // a program that prints something else
    if (!m || typeof m !== 'object') return;
    if (m.method) { // it asks for something: only a ping is answered
      if (m.id !== undefined) write(m.method === 'ping' ? { id: m.id, result: {} } : { id: m.id, error: { code: -32601, message: 'not supported' } });
      return;
    }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(new McpError(say(m.error))); else w.resolve(m.result);
  }
  child.stdout.on('data', (chunk) => {
    let from = 0;
    for (let at; (at = chunk.indexOf(10, from)) >= 0; from = at + 1) {
      const text = Buffer.concat([...buffer, chunk.subarray(from, at)]).toString('utf8');
      buffer = []; size = 0;
      if (text.trim()) read(text);
    }
    buffer.push(chunk.subarray(from));
    size += chunk.length - from;
    if (size > MAX_MESSAGE) end('it sent a message that is too long');
  });
  return {
    notify: async (method) => { write({ method }); },
    request: (method, params, ms) => new Promise((resolve, reject) => {
      if (closed) { reject(new McpError('its program ended')); return; }
      const id = ++next;
      const timer = setTimeout(() => {
        waiting.delete(id);
        write({ method: 'notifications/cancelled', params: { requestId: id } });
        reject(new McpError(`no answer in ${Math.round(ms / 1000)} s`));
      }, ms);
      const done = (fn) => (value) => { clearTimeout(timer); fn(value); };
      waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      write({ id, method, params });
    }),
    close: () => end('closed')
  };
}

async function bodyOf(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    if (size > MAX_MESSAGE) throw new McpError('it sent a message that is too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function overHttp({ url, headers }, onClose) {
  let session = null, version = null, next = 0;
  async function post(message, ms) {
    let res;
    try {
      // No redirects: the headers hold the key, and are for this address only.
      res = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(ms), body: JSON.stringify(Object.assign({ jsonrpc: '2.0' }, message)),
        headers: Object.assign({}, headers, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          session && { 'Mcp-Session-Id': session }, version && { 'MCP-Protocol-Version': version })
      });
      session = res.headers.get('mcp-session-id') || session;
      const text = await bodyOf(res);
      if (!res.ok) throw new McpError(`it answered ${res.status}`);
      if (message.id === undefined) return null;
      const parts = /^text\/event-stream/i.test(res.headers.get('content-type') || '')
        ? text.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n')) : [text];
      for (const part of parts) {
        let m = null;
        try { m = JSON.parse(part); } catch (e) { continue; }
        if (!m || m.id !== message.id || m.method) continue;
        if (m.error) throw new McpError(say(m.error));
        return m.result;
      }
      throw new McpError('its answer was not understood');
    } catch (e) {
      if (!(e instanceof McpError) || /answered 404/.test(e.message)) onClose(); // the next call connects again
      throw e instanceof McpError ? e : new McpError(e.name === 'TimeoutError' ? `no answer in ${Math.round(ms / 1000)} s` : 'it cannot be reached');
    }
  }
  return {
    agreed: (v) => { version = v; },
    notify: (method) => post({ method }, START_MS),
    request: (method, params, ms) => post({ id: ++next, method, params }, ms),
    close: onClose
  };
}

// -> { tools(), call(name, arguments, ms), close() }
async function connect(target, onClose = () => {}) {
  const link = target.url ? overHttp(target, onClose) : overStdio(target, onClose);
  try {
    const hello = await link.request('initialize', CLIENT, START_MS);
    if (!hello || typeof hello.protocolVersion !== 'string') throw new McpError('it does not speak MCP');
    if (link.agreed) link.agreed(hello.protocolVersion);
    await link.notify('notifications/initialized');
  } catch (e) { link.close(); throw e; }
  return {
    async tools() {
      const all = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const r = await link.request('tools/list', cursor ? { cursor } : {}, START_MS);
        if (!r || !Array.isArray(r.tools)) throw new McpError('it did not list its tools');
        all.push(...r.tools);
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      return all;
    },
    call: (name, args, ms) => link.request('tools/call', { name, arguments: args }, ms),
    close: link.close
  };
}

module.exports = { connect, McpError, startPlan };
