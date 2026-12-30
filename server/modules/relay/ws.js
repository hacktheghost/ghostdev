'use strict';
/*
 * WebSocket (RFC 6455), server and client, on Node's built-ins. Binary and text messages,
 * fragments, ping and pong, close codes; no extensions, so nothing is ever compressed.
 *
 * relay/ws.js and server/modules/relay/ws.js are the same file: the relay runs without the
 * rest of the repository. server/test/relay-units.test.js fails when they differ.
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CONT = 0, TEXT = 1, BINARY = 2, CLOSE = 8, PING = 9, PONG = 10;
const EMPTY = Buffer.alloc(0);
const CLOSE_WAIT_MS = 2000;
const acceptOf = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');
const utf8 = new TextDecoder('utf-8', { fatal: true });

// One end of an open connection. Events: message(Buffer | string), pong, close(code, reason).
// A close event always comes, once; 1006 when the other side just went away.
class Conn extends EventEmitter {
  constructor(socket, { client, maxMessage = 1 << 20, protocol = '' }) {
    super();
    this.socket = socket;
    this.client = client; // a client masks what it sends, a server must not
    this.maxMessage = maxMessage;
    this.protocol = protocol;
    this.closed = false;
    this.closing = false;
    this.code = 1006;
    this.reason = '';
    this.chunks = [];
    this.size = 0;
    this.need = 2;
    this.parts = [];
    this.partSize = 0;
    this.partType = 0;
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.destroy());
    socket.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.timer);
      this.emit('close', this.code, this.reason);
    });
  }

  // Messages are read from here on: whoever has the connection listens by now.
  start() { if (!this.started) { this.started = true; this.socket.on('data', (chunk) => this.read(chunk)); } return this; }

  get buffered() { return this.socket.writableLength; }
  pause() { this.socket.pause(); }
  resume() { this.socket.resume(); }

  read(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (!this.closed && this.size >= this.need) {
      if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
      const buffer = this.chunks[0];
      const used = this.frame(buffer);
      if (!used) return;
      this.chunks = used < buffer.length ? [buffer.subarray(used)] : [];
      this.size -= used;
      this.need = 2;
    }
  }

  // Handles one frame at the start of `b`; 0 when it is not complete yet (this.need says what is).
  frame(b) {
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 15, masked = (b[1] & 0x80) !== 0;
    if (b[0] & 0x70) return this.fail(1002, 'reserved bits');
    if (masked === this.client) return this.fail(1002, 'masking');
    let length = b[1] & 127, at = 2;
    if (length === 126) {
      if (b.length < (this.need = 4)) return 0;
      length = b.readUInt16BE(2); at = 4;
    } else if (length === 127) {
      if (b.length < (this.need = 10)) return 0;
      if (b.readUInt32BE(2)) return this.fail(1009, 'too big');
      length = b.readUInt32BE(6); at = 10;
    }
    if (op >= 8 && (!fin || length > 125)) return this.fail(1002, 'control frame');
    if (op < 8 && this.partSize + length > this.maxMessage) return this.fail(1009, 'too big');
    const total = at + (masked ? 4 : 0) + length;
    if (b.length < (this.need = total)) return 0;
    let payload;
    if (masked) {
      const mask = b.subarray(at, at + 4);
      payload = Buffer.allocUnsafe(length);
      for (let i = 0, from = at + 4; i < length; i++) payload[i] = b[from + i] ^ mask[i & 3];
    } else payload = Buffer.from(b.subarray(at, at + length));
    this.handle(op, fin, payload);
    return total;
  }

  handle(op, fin, payload) {
    if (op === PING) { if (!this.closing) this.write(PONG, payload); return; }
    if (op === PONG) { this.emit('pong'); return; }
    if (op === CLOSE) {
      this.code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.reason = payload.subarray(2).toString('utf8');
      if (!this.closing) { this.closing = true; this.write(CLOSE, payload.subarray(0, 2)); }
      this.socket.end();
      this.timer = setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS);
      return;
    }
    if (op !== CONT && op !== TEXT && op !== BINARY) { this.fail(1002, 'opcode'); return; }
    if ((op === CONT) !== (this.partType !== 0)) { this.fail(1002, 'fragments'); return; }
    if (op !== CONT) this.partType = op;
    this.parts.push(payload);
    this.partSize += payload.length;
    if (!fin) return;
    const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    const type = this.partType;
    this.parts = [];
    this.partSize = this.partType = 0;
    if (this.closing) return;
    let message = whole;
    if (type === TEXT) { try { message = utf8.decode(whole); } catch (e) { this.fail(1007, 'not UTF-8'); return; } }
    this.emit('message', message);
  }

  fail(code, reason) {
    this.close(code, reason);
    this.code = code;
    this.reason = reason;
    this.socket.destroy();
    return 0;
  }

  write(op, payload) {
    const socket = this.socket;
    if (socket.destroyed || !socket.writable) return;
    const length = payload.length;
    const head = Buffer.allocUnsafe(14);
    let at = 2;
    head[0] = 0x80 | op;
    if (length < 126) head[1] = length;
    else if (length < 65536) { head[1] = 126; head.writeUInt16BE(length, 2); at = 4; }
    else { head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(length, 6); at = 10; }
    let body = payload;
    if (this.client) {
      head[1] |= 0x80;
      const mask = crypto.randomBytes(4);
      mask.copy(head, at);
      at += 4;
      body = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) body[i] = payload[i] ^ mask[i & 3];
    }
    socket.cork();
    socket.write(head.subarray(0, at));
    if (length) socket.write(body);
    socket.uncork();
  }

  // A string goes as text, bytes as binary.
  send(data) {
    if (this.closing) return;
    if (typeof data === 'string') this.write(TEXT, Buffer.from(data));
    else this.write(BINARY, data);
  }
  ping() { if (!this.closing) this.write(PING, EMPTY); }

  close(code = 1000, reason = '') {
    if (this.closing) return;
    this.closing = true;
    const text = Buffer.from(String(reason)).subarray(0, 120);
    const body = Buffer.allocUnsafe(2 + text.length);
    body.writeUInt16BE(code, 0);
    text.copy(body, 2);
    this.write(CLOSE, body);
    this.timer = setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS);
  }
  destroy() { this.socket.destroy(); }
}

function refuse(socket, status, message = '') {
  socket.on('error', () => {});
  if (socket.writable) socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || ''}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`);
  setTimeout(() => socket.destroy(), 1000).unref();
}

// Server side: answer an "upgrade" event. Returns the connection, or null after refusing it.
function accept(req, socket, head, options = {}) {
  const key = String(req.headers['sec-websocket-key'] || '');
  if (req.method !== 'GET' || String(req.headers.upgrade).toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' || Buffer.from(key, 'base64').length !== 16) {
    refuse(socket, 400, 'not a websocket request');
    return null;
  }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(key)}\r\n\r\n`);
  if (head && head.length) socket.unshift(head);
  return new Conn(socket, Object.assign({}, options, { client: false })).start();
}

// Client side: ws:// or wss://. The certificate is checked as Node checks any https request.
function connect(address, { headers = {}, protocols = [], timeout = 15000, maxMessage, tls = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const secure = url.protocol === 'wss:';
    if (!secure && url.protocol !== 'ws:') throw new Error(`not a websocket address: ${url.protocol}`);
    const key = crypto.randomBytes(16).toString('base64');
    const req = (secure ? https : http).request(Object.assign({
      host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || (secure ? 443 : 80), path: url.pathname + url.search, method: 'GET', agent: false,
      headers: Object.assign({ Host: url.host }, headers, {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key
      }, protocols.length ? { 'Sec-WebSocket-Protocol': protocols.join(', ') } : {})
    }, secure ? tls : {}));
    const timer = setTimeout(() => req.destroy(new Error('the websocket did not open in time')), timeout);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('response', (res) => {
      clearTimeout(timer);
      res.resume();
      reject(Object.assign(new Error(`the websocket was refused (${res.statusCode})`), { status: res.statusCode }));
      req.destroy();
    });
    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const protocol = String(res.headers['sec-websocket-protocol'] || '');
      if (res.headers['sec-websocket-accept'] !== acceptOf(key) || (protocol && !protocols.includes(protocol))) {
        socket.destroy();
        reject(new Error('not a websocket answer'));
        return;
      }
      if (head.length) socket.unshift(head);
      const conn = new Conn(socket, { client: true, maxMessage, protocol });
      resolve(conn);
      // The first message may have come with the answer, and who waits for this promise has not
      // had a chance to listen yet.
      setImmediate(() => conn.start());
    });
    req.end();
  });
}

module.exports = { accept, connect, refuse, Conn };
