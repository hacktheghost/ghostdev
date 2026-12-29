'use strict';
// Is this command line Claude Code? The process tree is walked by inspector.js.
const P = require('path');

function isClaudeArgv(argv) {
  const base = P.basename(argv[0] || '');
  if (base === 'claude' || base === 'claude.exe') return true;
  if (!/^(node|bun)$/.test(base)) return false;
  const script = argv.slice(1).find((a) => a && !a.startsWith('-')) || '';
  return P.basename(script) === 'claude' || /\/@anthropic-ai\/claude-code\//.test(script);
}

module.exports = { isClaudeArgv };
