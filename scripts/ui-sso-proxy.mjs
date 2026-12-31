#!/usr/bin/env node
// Stands in for an identity proxy (Authentik's forward auth in nginx-proxy-manager), for
// scripts/ui-stack.sh --sso. Loopback only, and no identity provider: whoever opens
// /sso/as?user=NAME is NAME from then on.
//
//   node scripts/ui-sso-proxy.mjs LISTEN_PORT UPSTREAM_PORT FROM_ADDRESS HEADER    (the secret: SSO_SECRET)
//
// Without a user every page is sent to /sso/login, as the real ones do. With one, the request
// goes on to nginx from FROM_ADDRESS with the user name and the secret, set here: what the
// browser sent under those names is thrown away. /sso/out signs out.
import http from 'node:http';
import net from 'node:net';

const [listen, upstream] = process.argv.slice(2, 4).map(Number);
const [from, header] = process.argv.slice(4);
const secret = process.env.SSO_SECRET;
const userOf = (req) => decodeURIComponent(/(?:^|;\s*)sso_user=([^;]*)/.exec(req.headers.cookie || '')?.[1] || '');
const page = (res, body) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(`<!doctype html><title>Stand-in sign-in</title><h1>Stand-in sign-in</h1>${body}`);

function headersFor(req, user) {
  const out = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (name !== header.toLowerCase() && name !== 'x-ghostdev-proxy-secret' && !name.startsWith('x-forwarded-')) out.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  }
  out.push(header, user, 'X-Ghostdev-Proxy-Secret', secret, 'X-Forwarded-For', req.socket.remoteAddress, 'X-Forwarded-Proto', 'http');
  return out;
}

const proxy = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stand-in');
  if (url.pathname === '/sso/as') { res.writeHead(302, { Location: '/', 'Set-Cookie': `sso_user=${encodeURIComponent(url.searchParams.get('user') || '')}; Path=/; HttpOnly; SameSite=Lax` }).end(); return; }
  if (url.pathname === '/sso/out') { res.writeHead(302, { Location: '/sso/login', 'Set-Cookie': 'sso_user=; Path=/; Max-Age=0' }).end(); return; }
  if (url.pathname === '/sso/login') { page(res, '<form action="/sso/as"><input name="user" autofocus><button>Sign in</button></form>'); return; }
  const user = userOf(req);
  if (!user) { req.resume(); res.writeHead(302, { Location: '/sso/login' }).end(); return; }
  const out = http.request({ host: '127.0.0.1', port: upstream, localAddress: from, method: req.method, path: req.url, headers: headersFor(req, user), agent: false }, (answer) => {
    res.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(res);
    answer.on('close', () => { if (!answer.complete) res.destroy(); }); // cut there, cut here
  });
  out.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
  res.on('close', () => out.destroy());
  req.pipe(out);
});
proxy.on('upgrade', (req, socket, head) => {
  const user = userOf(req);
  socket.on('error', () => socket.destroy());
  if (!user) { socket.end('HTTP/1.1 302 Found\r\nLocation: /sso/login\r\nConnection: close\r\n\r\n'); return; }
  const out = net.connect({ host: '127.0.0.1', port: upstream, localAddress: from }, () => {
    const headers = headersFor(req, user);
    let text = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < headers.length; i += 2) text += `${headers[i]}: ${headers[i + 1]}\r\n`;
    out.write(text + '\r\n');
    out.write(head);
    out.pipe(socket).pipe(out);
  });
  for (const [a, b] of [[out, socket], [socket, out]]) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
});
proxy.listen(listen, '127.0.0.1');
