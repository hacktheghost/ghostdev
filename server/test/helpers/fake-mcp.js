'use strict';
// A small MCP server for the tests of the hub. FAKE_MCP_LOG: a file that gets every call.
const fs = require('fs');
// A bare `node --test` takes every file under test/ for a test: without its log this one is not being used as a server, and waiting on stdin would hold the run for ever.
if (!process.env.FAKE_MCP_LOG) process.exit(0);
const rl = require('readline').createInterface({ input: process.stdin });
const tools = [
  { name: 'read', description: 'Reads', inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'write', description: 'Writes', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
  { name: 'plan', description: 'Plans, then does', annotations: { readOnlyHint: false }, _meta: { 'ghostdev/approval': { preview: { go: false }, approved: { go: true, by: 'user' } } },
    inputSchema: { type: 'object', properties: { x: { type: 'string' }, go: { type: 'boolean' }, by: { type: 'string' } }, required: ['x', 'go'] } },
  { name: 'die', description: 'Ends', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }
];
const text = (s, isError) => ({ content: [{ type: 'text', text: s }], isError: !!isError });
process.stdout.write('hello, not JSON\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const p = m.params || {};
  let result = {};
  if (m.method === 'initialize') result = { protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
  if (m.method === 'tools/list') result = p.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: 'more' };
  if (m.method === 'tools/call') {
    if (process.env.FAKE_MCP_LOG) fs.appendFileSync(process.env.FAKE_MCP_LOG, JSON.stringify({ name: p.name, args: p.arguments, ws: process.env.GHOSTDEV_WS || null }) + '\n');
    if (p.name === 'die') process.exit(1);
    if (p.name === 'plan' && p.arguments.x === 'impossible') result = text('cannot', true);
    else if (p.name === 'plan') result = text(p.arguments.go ? `did ${p.arguments.x}` : `would do ${p.arguments.x}`);
    else result = text(`${p.name} ${JSON.stringify(p.arguments)} key=${process.env.KEY || ''} env=${Object.keys(process.env).filter((k) => /TOKEN|AUTH$/.test(k)).join()}`);
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
});
