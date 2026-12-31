'use strict';
// The tokens of the sessions a provider's models worked in, read from what their CLI writes down:
//   Claude Code   <home>/projects/<folder>/<conversation>.jsonl: every answer with its id, model and
//                 usage; its subagents in <conversation>/subagents/*.jsonl. The line "cost-state"
//                 holds the totals of the conversation, small background requests included: what is
//                 in them and in no answer is recorded as the rest
//   Qwen Code     <home>/usage/token-usage-<month>.jsonl, one line per request
// Files are read from where the last reading ended. Nothing but counts is taken from them.
const fs = require('fs');
const P = require('path');
const { inside } = require('../paths');

const fsp = fs.promises;
const CHUNK = 4 * 1024 * 1024;
const int = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

// Calls line(object) for every complete new line of `file`; `at` holds { offset } between calls.
async function follow(file, at, line) {
  let handle;
  try { handle = await fsp.open(file, 'r'); } catch (e) { return; }
  try {
    const { size } = await handle.stat();
    if (size < at.offset) at.offset = 0; // written anew
    let rest = Buffer.alloc(0);
    let pos = at.offset;
    while (pos < size) {
      const chunk = Buffer.alloc(Math.min(CHUNK, size - pos));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(10) + 1;
      for (const text of data.subarray(0, end).toString('utf8').split('\n')) {
        if (!text.includes('"usage"') && !text.includes('"cost-state"') && !text.includes('Tokens"')) continue;
        try { line(JSON.parse(text)); } catch (e) { /* not a line of ours */ }
      }
      at.offset += end;
      rest = Buffer.from(data.subarray(end));
    }
  } finally { await handle.close(); }
}

// add({ id, at, model, hit, miss, out, conversation, source, requests }) records an answer;
// known(conversation) -> { model: { hit, miss, out } } what is recorded of it, the rest left out.
function createMeter({ home, add, known }) {
  const offsets = new Map(); // file -> { offset }
  const at = (file) => { if (!offsets.has(file)) offsets.set(file, { offset: 0 }); return offsets.get(file); };

  async function confined(root, file) {
    try {
      const [r, f] = await Promise.all([fsp.realpath(root), fsp.realpath(file)]);
      return inside(r, f) && f !== r ? f : null;
    } catch (e) { return null; }
  }

  const answer = (o, conversation) => {
    const message = o && o.type === 'assistant' && o.message;
    if (!message || !message.usage || typeof message.id !== 'string' || message.model === '<synthetic>') return;
    const u = message.usage;
    add({ id: message.id.slice(0, 120), at: Date.parse(o.timestamp) || Date.now(), model: String(message.model || ''), conversation, source: 'cli',
      hit: int(u.cache_read_input_tokens), miss: int(u.input_tokens) + int(u.cache_creation_input_tokens), out: int(u.output_tokens) });
  };

  async function subagentFiles(dir) {
    const found = [];
    const walk = async (folder, depth) => {
      let names = [];
      try { names = await fsp.readdir(folder, { withFileTypes: true }); } catch (e) { return; }
      for (const n of names) {
        if (n.isDirectory() && depth < 3) await walk(P.join(folder, n.name), depth + 1);
        else if (n.isFile() && n.name.endsWith('.jsonl') && found.length < 500) found.push(P.join(folder, n.name));
      }
    };
    await walk(dir, 0);
    return found;
  }

  async function claude(transcript) {
    const file = await confined(P.join(home, 'projects'), transcript);
    if (!file || !file.endsWith('.jsonl')) return;
    const conversation = P.basename(file, '.jsonl');
    let state = null;
    await follow(file, at(file), (o) => { if (o.type === 'cost-state') state = o; else answer(o, conversation); });
    for (const sub of await subagentFiles(file.slice(0, -'.jsonl'.length))) await follow(sub, at(sub), (o) => answer(o, conversation));
    if (!state || !state.modelUsage) return;
    const have = known(conversation);
    const said = new Map();
    for (const [name, u] of Object.entries(state.modelUsage)) {
      const id = name.replace(/\[1m\]$/i, '');
      const sum = said.get(id) || { hit: 0, miss: 0, out: 0 };
      sum.hit += int(u.cacheReadInputTokens); sum.miss += int(u.inputTokens) + int(u.cacheCreationInputTokens); sum.out += int(u.outputTokens);
      said.set(id, sum);
    }
    for (const [model, sum] of said) {
      const own = have[model] || { hit: 0, miss: 0, out: 0 };
      // Not a total of the whole conversation (it was resumed): nothing can be told from it.
      if (sum.out < own.out || sum.miss < own.miss || sum.hit < own.hit) continue;
      const rest = { hit: sum.hit - own.hit, miss: sum.miss - own.miss, out: sum.out - own.out };
      add({ id: `rest:${conversation}:${model}`, at: Date.now(), model, conversation, source: 'rest', requests: 0, ...rest });
    }
  }

  async function qwen() {
    const dir = P.join(home, 'usage');
    let names = [];
    try { names = (await fsp.readdir(dir)).filter((n) => /^token-usage-\d{4}-\d{2}\.jsonl$/.test(n)).sort().slice(-3); } catch (e) { return; }
    for (const name of names) {
      await follow(P.join(dir, name), at(P.join(dir, name)), (o) => {
        if (typeof o.id !== 'string') return;
        const hit = int(o.cachedTokens);
        add({ id: `q:${o.id.slice(0, 100)}`, at: Date.parse(o.timestamp) || Date.now(), model: String(o.model || ''), conversation: String(o.sessionId || ''), source: 'cli',
          hit, miss: Math.max(0, int(o.inputTokens) - hit), out: int(o.outputTokens) });
      });
    }
  }

  return { claude, qwen };
}

module.exports = { createMeter, follow };
