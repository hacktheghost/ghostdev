'use strict';
// A minimal client of ghostdev-host in Node, without dependencies: the starting point for
// server/lib/host-driver.js. Usage:
//   ghostdev-host --state-dir /tmp/gd &
//   node client.js /tmp/gd
const fs = require('fs');
const net = require('net');
const P = require('path');

const MAX_FRAME = 16 * 1024 * 1024;

function connect(stateDir, onEvent = () => {}) {
  const info = JSON.parse(fs.readFileSync(P.join(stateDir, 'host.json'), 'utf8'));
  const socket = net.connect(info.endpoint);
  const pending = new Map();
  let nextId = 1;
  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length > MAX_FRAME) return socket.destroy(new Error('frame too long'));
      if (buffer.length < 4 + length) return;
      const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
      buffer = buffer.subarray(4 + length);
      if (message.ev) { onEvent(message.ev, message.p); continue; }
      const waiting = pending.get(message.id);
      if (!waiting) continue;
      pending.delete(message.id);
      if (message.ok) waiting.resolve(message.r);
      else waiting.reject(Object.assign(new Error(message.e.message), { code: message.e.code }));
    }
  });
  socket.on('close', () => {
    for (const waiting of pending.values()) waiting.reject(Object.assign(new Error('host connection closed'), { code: 'closed' }));
    pending.clear();
  });
  socket.on('error', () => {}); // 'close' follows

  function call(m, p = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const body = Buffer.from(JSON.stringify({ id, m, p }), 'utf8');
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length, 0);
      pending.set(id, { resolve, reject });
      socket.write(Buffer.concat([head, body]));
    });
  }

  // hello must be the first frame; everything else is refused before it.
  const ready = call('hello', { token: info.token, protocol: info.protocol });
  return { call, ready, close: () => socket.end() };
}

async function main() {
  const host = connect(process.argv[2], (ev, p) => console.log('event', ev, JSON.stringify(p)));
  console.log('hello', await host.ready);
  const name = `demo-${process.pid}`;
  const { pane } = await host.call('create', { name, argv: ['sh', '-c', 'echo "hello from $0"; cat'], cwd: '/tmp', env: { DEMO: '1' } });
  await new Promise((r) => setTimeout(r, 200));
  console.log('screen', JSON.stringify((await host.call('capture', { panes: [pane] })).screens[pane].trimEnd()));
  console.log('list', JSON.stringify((await host.call('list')).sessions.map((s) => `${s.name} ${s.panes[0].id} ${s.panes[0].size} ${s.cmd}`)));
  console.log('missing', await host.call('peek', { name: 'no-such-session' }).catch((e) => `${e.code}: ${e.message}`));
  await host.call('kill', { name });
  await new Promise((r) => setTimeout(r, 100));
  host.close();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { connect };
