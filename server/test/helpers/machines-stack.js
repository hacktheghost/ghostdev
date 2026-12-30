'use strict';
// Test support (no tests here): two or three real servers with folders, state and terminals of
// their own, as if on different machines, and a plug between them that can be pulled.
const http = require('http');
const net = require('net');
const P = require('path');
const { createHarness, waitFor } = require('./server-harness');
const { listen } = require('./ports');
const ws = require('../../modules/relay/ws');

const WEB = P.join(__dirname, '..', '..', '..', 'web');

// The network in front of a machine: cut() closes everything and refuses, freeze() keeps
// connections open and passes nothing on, mend() ends both. `bytes` is all that went through.
async function createPlug(port) {
  const sockets = new Set(), bytes = [];
  let mode = 'open', target = port;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket));
    if (mode === 'cut') { socket.destroy(); return; }
    if (mode === 'frozen') { socket.resume(); return; }
    const far = net.connect(target, '127.0.0.1');
    sockets.add(far);
    far.on('error', () => socket.destroy()).on('close', () => { sockets.delete(far); socket.destroy(); });
    socket.on('close', () => far.destroy());
    socket.on('data', (d) => { bytes.push(d); if (mode === 'open') far.write(d); });
    far.on('data', (d) => { bytes.push(d); if (mode === 'open') socket.write(d); });
  });
  const own = await listen(server);
  const drop = () => { for (const s of [...sockets]) s.destroy(); };
  return {
    port: own, url: `http://127.0.0.1:${own}`,
    seen: () => Buffer.concat(bytes).toString('latin1'),
    cut() { mode = 'cut'; drop(); },
    freeze() { mode = 'frozen'; },
    mend(to) { if (to) target = to; drop(); mode = 'open'; },
    close: () => new Promise((r) => { server.close(r); drop(); })
  };
}

// What nginx does in an install: /api without its prefix to the server, websockets included
// (the locations of install/nginx-ghostdev.conf.tmpl), and /tty to ttyd.
async function createNginx(serverPort) {
  const strip = (url) => url.replace(/^\/api/, '');
  const server = http.createServer((req, res) => {
    const out = http.request({ host: '127.0.0.1', port: serverPort, method: req.method, path: strip(req.url), headers: req.headers }, (answer) => { res.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(res); });
    out.on('error', () => res.destroy());
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    const out = net.connect(serverPort, '127.0.0.1', () => {
      out.write(`${req.method} ${strip(req.url)} HTTP/1.1\r\n${req.rawHeaders.map((v, i) => (i % 2 ? `${v}\r\n` : `${v}: `)).join('')}\r\n`);
      out.write(head);
      out.pipe(socket).pipe(out);
    });
    for (const [a, b] of [[out, socket], [socket, out]]) { sockets.add(a); a.on('error', () => b.destroy()).on('close', () => { sockets.delete(a); b.destroy(); }); }
  });
  const port = await listen(server);
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); for (const s of sockets) s.destroy(); }) };
}

// A server on a box of its own. gateway: false for one that sits behind nginx.
async function createMachine(name, { env = {}, options = {}, gateway = true, box = createHarness(`gdm-${name}-`) } = {}) {
  const app = await box.boot(Object.assign({ GHOSTDEV_NODE_LABEL: name }, gateway ? { GHOSTDEV_WEB_ROOT: WEB, GHOSTDEV_BASIC_AUTH: '' } : {}, env), options);
  const m = {
    name, box, app, port: app.port, url: `http://127.0.0.1:${app.port}`,
    cookie: '',
    api(method, path, opts = {}) {
      return app.api(method, (gateway ? '/api' : '') + path, Object.assign({}, opts, { headers: Object.assign(m.cookie ? { cookie: m.cookie } : {}, opts.headers) }));
    },
    get: async (path) => (await m.api('GET', path)).json,
    post: (path, body = {}) => m.api('POST', path, { body }),
    subscribe: () => app.subscribe(`${gateway ? '/api' : ''}/events`),
    // As the web app does it: /machines/call?machine=&call=.
    on: (id, method, path, body, headers) => {
      const [call, query] = path.split('?');
      return m.api(method, `/machines/call?machine=${id}&call=${encodeURIComponent(call)}${query ? `&${query}` : ''}`, { body, headers });
    },
    state: (id, state, options2) => waitFor(async () => (await m.get('/machines')).machines.find((x) => x.id === id && (x.state === state || `${x.state}:${x.reason}` === state)), Object.assign({ what: `${id} ${state}` }, options2)),
    // The page's side of a terminal: { conn, text(), closed }.
    async terminal(id, session, { ticket, size = { columns: 90, rows: 28 } } = {}) {
      const given = ticket || (await m.post('/machines/ticket', { machine: id })).json.ticket;
      const conn = await ws.connect(`ws://127.0.0.1:${app.port}${gateway ? '/api' : ''}/machines/tty?arg=${encodeURIComponent(`${session}@${id}`)}&t=${given}`);
      const t = { conn, chunks: [], closed: null, text: () => Buffer.concat(t.chunks).toString(), type: (text) => conn.send(Buffer.from(`0${text}`)), resize: (columns, rows) => conn.send(Buffer.from(`1${JSON.stringify({ columns, rows })}`)) };
      conn.on('message', (d) => { const b = Buffer.from(d); if (b[0] === 0x30) t.chunks.push(b.subarray(1)); });
      conn.on('close', (code) => { t.closed = code; });
      conn.send(Buffer.from(JSON.stringify(size)));
      return t;
    },
    close: async () => { await app.close(); await box.cleanup(); }
  };
  return m;
}

// `home` gets to use `machine`, at `address`. Resolves the machine as /machines/add answers.
async function pairMachines(home, machine, { address = machine.url, name } = {}) {
  const allowed = await machine.post('/machines/allow');
  if (allowed.status !== 200) throw new Error(allowed.text);
  const added = await home.post('/machines/add', { address, code: allowed.json.code, name });
  if (added.status !== 200) throw new Error(added.text);
  await home.state(added.json.id, 'online');
  return added.json;
}

module.exports = { createPlug, createNginx, createMachine, pairMachines, WEB };
