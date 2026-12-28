'use strict';
// Finding Claude Code in a pane's process tree (for sessions we did not start ourselves).
const fsp = require('fs').promises;
const P = require('path');
const { readText } = require('./util');

function isClaudeArgv(argv) {
  const base = P.basename(argv[0] || '');
  if (base === 'claude' || base === 'claude.exe') return true;
  if (!/^(node|bun)$/.test(base)) return false;
  const script = argv.slice(1).find((a) => a && !a.startsWith('-')) || '';
  return P.basename(script) === 'claude' || /\/@anthropic-ai\/claude-code\//.test(script);
}

// Walk a pane's process tree. true/false, or null when /proc can't answer.
async function procHasClaude(pid, depth, budget) {
  const cmdline = await readText(`/proc/${pid}/cmdline`);
  if (!cmdline) return depth === 0 ? null : false;
  if (isClaudeArgv(cmdline.split('\0'))) return true;
  if (depth >= 4) return false;
  let kids = '';
  try {
    for (const tid of await fsp.readdir(`/proc/${pid}/task`)) {
      kids += ' ' + await fsp.readFile(`/proc/${pid}/task/${tid}/children`, 'utf8');
    }
  } catch (e) { return depth === 0 ? null : false; }
  for (const kid of kids.split(/\s+/).filter(Boolean)) {
    if (--budget.n < 0) break;
    if (await procHasClaude(kid, depth + 1, budget)) return true;
  }
  return false;
}

// Caches the answer per pane for a few seconds: `has(pane)` with pane = { pid, cmd }.
function createClaudeDetector() {
  const cache = new Map(); // pane pid -> { at, cmd, value }
  return {
    async has(pane) {
      if (pane.cmd === 'claude') return true;
      const hit = cache.get(pane.pid);
      if (hit && Date.now() - hit.at < 3000 && hit.cmd === pane.cmd) return hit.value;
      let value = await procHasClaude(pane.pid, 0, { n: 64 });
      if (value === null) value = pane.cmd === 'node';
      cache.set(pane.pid, { at: Date.now(), cmd: pane.cmd, value });
      return value;
    },
    prune(pids) {
      for (const pid of cache.keys()) if (!pids.has(pid)) cache.delete(pid);
    }
  };
}

module.exports = { isClaudeArgv, createClaudeDetector };
