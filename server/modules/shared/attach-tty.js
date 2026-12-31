'use strict';
// This server as a client of its own terminals: the session host's websocket, or ttyd's. For
// what stands between a terminal and somebody who does not get ttyd itself: another machine
// (modules/machines/peer.js) and people the server is shared with (lib/shared-tty.js).
const { connect } = require('../relay/ws');

const MAX_MESSAGE = 4 * 1024 * 1024;

// env: the server's. view: ask config/ghostdev-ttyd to attach without the right to type.
function attachTtyd(env, session, { view = false } = {}) {
  const port = Number(env.GHOSTDEV_TTYD_PORT) || 7681;
  const basic = env.GHOSTDEV_BASIC_AUTH ? Buffer.from(env.GHOSTDEV_BASIC_AUTH).toString('base64') : '';
  return connect(`ws://127.0.0.1:${port}/tty/ws?arg=${encodeURIComponent(session)}${view ? '&arg=view' : ''}`, {
    protocols: ['tty'], maxMessage: MAX_MESSAGE,
    headers: Object.assign({ origin: `http://127.0.0.1:${port}` }, basic ? { authorization: `Basic ${basic}` } : {})
  });
}

// The page does not know ttyd's password and must not: its first message gets it here.
function withToken(env, data) {
  const basic = env.GHOSTDEV_BASIC_AUTH;
  if (!basic) return data;
  try { return Buffer.from(JSON.stringify(Object.assign(JSON.parse(data.toString()), { AuthToken: Buffer.from(basic).toString('base64') }))); } catch (e) { return data; }
}

module.exports = { attachTtyd, withToken, MAX_MESSAGE };
