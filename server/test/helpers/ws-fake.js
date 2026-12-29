'use strict';
// Test support (no tests here): a websocket server just large enough to stand in for the
// terminal host. Unfragmented frames only, which is all a browser sends for small messages.
const http = require('http');
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), Buffer.from(new BigUint64Array([BigInt(length)]).buffer).reverse()]);
  return Buffer.concat([head, payload]);
}

// onConnection(client): client = { url, origin, messages: [{ text } | { bytes }], send(bytes), close(code), closed }.
// client.onMessage, when set, is called for each message.
async function createFakeHost(onConnection) {
  const clients = [];
  const server = http.createServer((req, res) => { res.writeHead(426); res.end(); });
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = {
      url: req.url, origin: req.headers.origin, messages: [], closed: null, onMessage: null,
      send: (bytes) => socket.write(frame(2, Buffer.from(bytes))),
      close(code) {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code);
        socket.end(frame(8, body));
      }
    };
    clients.push(client);
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        let length = buffer[1] & 127, at = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); at = 10; }
        if (buffer.length < at + 4 + length) return;
        const mask = buffer.subarray(at, at + 4);
        const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        const opcode = buffer[0] & 15;
        buffer = buffer.subarray(at + 4 + length);
        if (opcode === 8) { client.closed = payload.length >= 2 ? payload.readUInt16BE(0) : 1005; socket.end(); return; }
        if (opcode !== 1 && opcode !== 2) continue;
        const message = opcode === 1 ? { text: payload.toString('utf8') } : { bytes: payload };
        client.messages.push(message);
        if (client.onMessage) client.onMessage(message);
      }
    });
    socket.on('error', () => {});
    onConnection(client);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, clients, close() { server.close(); server.closeAllConnections(); } };
}

module.exports = { createFakeHost };
