'use strict';
// Test support (no tests here): the recorded Antigravity transcript, placed in a folder of the test.
const P = require('path');
const { pathToFileURL } = require('url');
const { WIN } = require('./platform');

const THROWAWAY = '/tmp/gd-agy-throwaway'; // the folder it was recorded in

// fixtures/chat/antigravity.jsonl with its throwaway folder replaced by `dir`. A POSIX path goes in as text. A
// Windows path has "\\", which JSON escapes, and the fixture has JSON inside JSON strings: there
// every string is rewritten at its own depth, with the path as Antigravity would write it on
// that system (native separators; a file:// address for the places that hold one).
function adaptAgy(fixture, dir) {
  if (!WIN) return fixture.replaceAll(THROWAWAY, dir);
  const place = (s) => s
    .replace(new RegExp(`file://${THROWAWAY}((?:/[\\w.-]+)*)`, 'g'), (all, rest) => pathToFileURL(P.join(dir, ...rest.split('/').filter(Boolean))).href)
    .replace(new RegExp(`${THROWAWAY}((?:/[\\w.-]+)*)`, 'g'), (all, rest) => P.join(dir, ...rest.split('/').filter(Boolean)));
  const walk = (value) => {
    if (typeof value === 'string') {
      if (/^\s*[[{]/.test(value)) {
        try { return JSON.stringify(walk(JSON.parse(value))); } catch (e) { /* text that only looks like JSON */ }
      }
      return place(value);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return fixture.split('\n').map((line) => (line.trim() ? JSON.stringify(walk(JSON.parse(line))) : line)).join('\n');
}

module.exports = { adaptAgy, THROWAWAY };
