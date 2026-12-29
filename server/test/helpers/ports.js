'use strict';
// Ports for tests that run next to every other test file (`node --test` runs the files at once).
const net = require('net');

// Listens on a port the kernel picks and resolves it. Never take a port from a fixed range: the
// other files, and other copies of this suite, scan the same one (docs/qa/flaky-tests.md).
function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
}

// A port nothing listens on, and that stays so until release(): { port, release }.
//
// "Listen on port 0, close, use the number" only finds a port that was free: the kernel may hand
// the same one to the next process that asks, and then something does answer there. Here the port
// is the local end of a connection this process keeps open, so a connect to it is refused, an
// explicit bind fails with EADDRINUSE and the kernel does not give it to a listener.
//
// Do not listen on the port after release(): connections of other processes may leave from the
// same local port (the kernel shares it between connections, not with listeners), and it is then
// still taken.
async function heldPort() {
  let accept;
  const accepted = new Promise((resolve) => { accept = resolve; });
  const anchor = net.createServer((socket) => { socket.on('error', () => {}); accept(socket); });
  const anchorPort = await listen(anchor);
  const client = net.connect(anchorPort, '127.0.0.1');
  client.on('error', () => {});
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  const peer = await accepted;
  const port = client.localPort;
  let released = null;
  const release = () => {
    if (!released) {
      released = new Promise((resolve) => {
        client.destroy();
        peer.destroy();
        anchor.close(() => resolve());
      });
    }
    return released;
  };
  return { port, release };
}

module.exports = { listen, heldPort };
