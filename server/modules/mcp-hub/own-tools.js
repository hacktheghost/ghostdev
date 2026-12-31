'use strict';
// ghostdev's own tools for agents, as MCP. Each one is a request to the /agent/ route that the
// `ghostdev` command uses, with the token of the session that calls: the same checks, limits and
// approvals, and no second way in. What they are is in server/data/capabilities.json; a name of
// theirs never holds "__", which is how the tools of the user's MCP servers are told apart.
const http = require('http');
const P = require('path');
const { tools, toolView, index } = require('../../lib/capabilities');
const { HEADER, READ_COMMANDS } = require('../../lib/agent-access');

const TIMEOUT = 150 * 1000; // starting an agent, or finishing a task that has checks
const POLL_MS = 1000;
const MAX_ANSWER = 4 * 1024 * 1024;

const text = (value, isError = false) => Object.assign({ content: [{ type: 'text', text: value }] }, isError ? { isError: true } : {});
const byName = new Map(tools.map((t) => [t.name, t]));

// The server itself, where this request reached it.
function ask(req, method, path, body, res) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { [HEADER]: req.headers[HEADER] };
    if (payload !== null) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const { localAddress, localPort } = req.socket;
    const out = http.request({ host: localAddress, port: localPort, method, path, headers, timeout: TIMEOUT }, (answer) => {
      const chunks = [];
      let size = 0;
      answer.on('data', (c) => { size += c.length; if (size > MAX_ANSWER) out.destroy(new Error('the answer is too long')); else chunks.push(c); });
      answer.on('error', reject);
      answer.on('end', () => {
        res.off('close', stop);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* not ours */ }
        resolve({ ok: answer.statusCode === 200 && json !== null, status: answer.statusCode, json });
      });
    });
    const stop = () => out.destroy(new Error('the call was given up'));
    res.on('close', stop);
    out.on('timeout', () => out.destroy(new Error('it took too long')));
    out.on('error', (e) => { res.off('close', stop); reject(e); });
    out.end(payload === null ? undefined : payload);
  });
}

const query = (path, given) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(given)) if (v !== undefined && v !== null && v !== false && v !== '') q.set(k, v === true ? '1' : String(v));
  return q.size ? `${path}?${q}` : path;
};

// A long text reads better on its own than inside JSON.
function shown(json) {
  if (json && typeof json === 'object' && !Array.isArray(json) && typeof json.text === 'string' && json.text.length > 200) {
    const { text: long, ...rest } = json;
    return `${long}\n\n${JSON.stringify(rest)}`;
  }
  return JSON.stringify(json);
}

// workspacePath(): the folder that relative paths start from.
function createOwnTools({ enabled, workspacePath }) {
  // Which tools this session has: those of a mission, of a chief and of databases only where the
  // routes behind them would answer.
  async function list(req, res) {
    if (!enabled) return [];
    const has = async (path) => { try { return await ask(req, 'GET', path, undefined, res); } catch (e) { return { ok: false }; } };
    const [mission, chief, db] = await Promise.all(['/agent/crew', '/agent/company', '/agent/db'].map(has));
    const on = { mission: mission.ok, chief: chief.ok, db: db.ok && Array.isArray(db.json.connections) && db.json.connections.length > 0 };
    return tools.filter((t) => !t.when || on[t.when]).map((t) => toolView(t, READ_COMMANDS));
  }

  async function call(req, res, agent, name, given) {
    const { input, call: how } = byName.get(name);
    const known = input.properties;
    const stray = Object.keys(given).find((k) => !Object.prototype.hasOwnProperty.call(known, k));
    if (stray !== undefined) return text(`There is no "${stray.slice(0, 40)}" here: ${Object.keys(known).join(', ') || 'this tool takes nothing'}.`, true);
    const missing = (input.required || []).find((k) => given[k] === undefined || given[k] === null || given[k] === '');
    if (missing) return text(`"${missing}" is missing: ${known[missing].description}.`, true);
    for (const [k, p] of Object.entries(known)) if (p.enum && given[k] !== undefined && !p.enum.includes(given[k])) return text(`"${k}" is one of ${p.enum.join(', ')}.`, true);
    const args = Object.assign({}, given);
    for (const key of how.paths || []) {
      if (args[key] === undefined || args[key] === '') continue;
      const whole = (p) => (typeof p === 'string' ? P.resolve(workspacePath(agent.workspaceId), p) : p);
      args[key] = Array.isArray(args[key]) ? args[key].map(whole) : whole(args[key]);
    }
    for (const [key, most] of Object.entries(how.max || {})) args[key] = Math.min(most, Number(args[key]) || most);
    const path = how.path.replace(/\{(\w+)\}/, (all, key) => { const v = args[key]; delete args[key]; return encodeURIComponent(v); });
    Object.assign(args, how.fixed);
    try {
      let answer = how.method === 'GET' ? await ask(req, 'GET', query(path, args), undefined, res) : await ask(req, 'POST', path, args, res);
      if (how.poll && answer.ok) {
        const { id } = answer.json, until = Date.now() + how.poll.seconds * 1000;
        while (answer.ok && answer.json[how.poll.field] === 'pending' && Date.now() < until && !res.destroyed) {
          if (!how.poll.wait) await new Promise((r) => { setTimeout(r, POLL_MS); });
          const wait = how.poll.wait && Math.max(1, Math.min(how.poll.wait, Math.round((until - Date.now()) / 1000)));
          answer = await ask(req, 'GET', query(how.poll.path, { id, wait }), undefined, res);
        }
      }
      if (answer.ok) return text(shown(answer.json));
      const said = (answer.json && answer.json.error) || `the server answered ${answer.status}`;
      const { error, params, ...more } = answer.json || {};
      return text(`${said}${Object.keys(more).length ? `\n${JSON.stringify(more)}` : ''}`, true);
    } catch (e) { return text(`ghostdev: ${e.message}`, true); }
  }

  return { list, call, has: (name) => enabled && byName.has(name), instructions: enabled ? `${index()}\n\n` : '' };
}

module.exports = { createOwnTools };
