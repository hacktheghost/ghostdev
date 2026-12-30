#!/usr/bin/env node
// What nginx does in a server install, for scripts/ui-stack.sh --ttyd: /tty/ goes to ttyd, the
// websocket included, and everything else, its own websockets too, to the ghostdev server. Loopback only.
//
//   node scripts/ui-tty-proxy.mjs LISTEN_PORT SERVER_PORT TTYD_PORT
//
// For checks of a lost connection (scripts/ui-reconnect-check.mjs), what a network does:
//   POST /__proxy/drop   cuts every open terminal connection, without a closing handshake
//   POST /__proxy/down   refuses everything from now on (and cuts), POST /__proxy/up ends that
import http from 'node:http';
import net from 'node:net';

const [listen, server, ttyd] = process.argv.slice(2).map(Number);
const isTty = (url) => /^\/tty(?:[/?]|$)/.test(url);
// The server only answers to its own address; ttyd compares Origin with Host, which stay as sent.
function headersFor(req) {
  if (isTty(req.url)) return req.headers;
  const headers = { ...req.headers, host: `127.0.0.1:${server}` };
  if (headers.origin) headers.origin = `http://127.0.0.1:${server}`;
  return headers;
}

const terminals = new Set();
let down = false;
const drop = () => { for (const socket of terminals) socket.destroy(); };

const proxy = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.startsWith('/__proxy/')) {
    const what = req.url.slice(9);
    if (what === 'down') down = true;
    if (what === 'up') down = false;
    if (what === 'drop' || what === 'down') drop();
    res.writeHead(204).end();
    return;
  }
  if (down) { req.socket.destroy(); return; }
  const out = http.request({ host: '127.0.0.1', port: isTty(req.url) ? ttyd : server, method: req.method, path: req.url, headers: headersFor(req) }, (answer) => {
    res.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(res);
  });
  out.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
  res.on('close', () => out.destroy());
  req.pipe(out);
});
proxy.on('upgrade', (req, socket, head) => {
  const tty = isTty(req.url);
  if (down || (!tty && !req.url.startsWith('/api/'))) { socket.destroy(); return; }
  if (tty) { terminals.add(socket); socket.on('close', () => terminals.delete(socket)); }
  const own = headersFor(req);
  const out = net.connect(tty ? ttyd : server, '127.0.0.1', () => {
    let text = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      text += `${name}: ${/^(host|origin)$/i.test(name) ? own[name.toLowerCase()] : req.rawHeaders[i + 1]}\r\n`;
    }
    out.write(text + '\r\n');
    out.write(head);
    out.pipe(socket).pipe(out);
  });
  for (const [a, b] of [[out, socket], [socket, out]]) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
});
proxy.listen(listen, '127.0.0.1');
