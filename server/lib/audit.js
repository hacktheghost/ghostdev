'use strict';
/*
 * Who did what: one line per state-changing request of the browser routes, with the built-in
 * sign-in on. <state>/auth-audit.jsonl (0600), and one older file of the same size beside it.
 * It names the action and what it was about, never what was typed or written. What is done
 * inside a terminal is not in it, and a process of the server's user can edit it: a record for
 * people who trust each other, not evidence.
 */
const fs = require('fs');
const P = require('path');

const FILE = 'auth-audit.jsonl';
const MAX_BYTES = 1024 * 1024;
const MAX_LIST = 500;
// Sent by pages on their own or many times a second, and says nothing about what anybody did.
const QUIET = new Set(['/sessions/watching', '/sessions/redraw', '/browser/drawn', '/browser/input', '/drops/chunk', '/machines/call', '/machines/ticket']);
const ABOUT = ['ws', 'id', 's', 'session', 'project', 'projectId', 'user', 'role', 'path', 'name', 'to', 'toDir'];

const clip = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);

function about(...sources) {
  const out = {};
  for (const source of sources) {
    for (const key of ABOUT) {
      const value = source instanceof URLSearchParams ? source.get(key) : source && source[key];
      if (typeof value === 'string' && value && !(key in out)) out[key] = clip(value);
    }
  }
  return out;
}

function append(stateDir, entry) {
  const file = P.join(stateDir, FILE);
  try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch (e) { /* none yet */ }
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

// The newest first.
function list(stateDir, limit = 100) {
  const wanted = Math.max(1, Math.min(MAX_LIST, Number(limit) || 100));
  const lines = [];
  for (const name of [`${FILE}.1`, FILE]) {
    try { lines.push(...fs.readFileSync(P.join(stateDir, name), 'utf8').split('\n').filter(Boolean)); } catch (e) { /* none */ }
  }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < wanted; i--) {
    try { out.push(JSON.parse(lines[i])); } catch (e) { /* cut short */ }
  }
  return out;
}

module.exports = { FILE, QUIET, about, append, list };
