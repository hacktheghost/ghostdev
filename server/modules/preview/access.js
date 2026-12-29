'use strict';
/*
 * Who may use the preview listener. The API issues a ticket for one workspace and port; the
 * listener trades it, once, for an HttpOnly cookie confined to that path. Both are HMACs with a
 * secret made at start, so a restart revokes everything.
 */
const crypto = require('crypto');

const TICKET_MS = 60 * 1000;
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_USED = 1000;

const cookieName = (ws, port) => `gdp_auth_${ws}_${port}`;

const equal = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// options: secure (the public origin is https); now, ticketMs, sessionMs for tests.
function createAccess({ secure = false, now = Date.now, ticketMs = TICKET_MS, sessionMs = SESSION_MS } = {}) {
  const secret = crypto.randomBytes(32);
  const used = new Map(); // signature of a redeemed ticket -> when it expires anyway
  const sign = (...parts) => crypto.createHmac('sha256', secret).update(parts.join('\n')).digest('base64url');

  return {
    ticket(ws, port) {
      const expires = now() + ticketMs;
      const nonce = crypto.randomBytes(9).toString('base64url');
      return `${expires}.${nonce}.${sign('ticket', ws, port, expires, nonce)}`;
    },

    // True the first time a ticket of this workspace and port is shown before it expires.
    redeem(ws, port, ticket) {
      const [expires, nonce, signature, rest] = String(ticket).split('.');
      if (!signature || rest !== undefined || !(Number(expires) > now())) return false;
      if (!equal(signature, sign('ticket', ws, port, expires, nonce))) return false;
      for (const [key, until] of used) if (until <= now()) used.delete(key);
      // Full of tickets that are still good: forgetting one would let it be used again.
      if (used.has(signature) || used.size >= MAX_USED) return false;
      used.set(signature, Number(expires));
      return true;
    },

    // The Set-Cookie line that lets this browser in.
    cookie(ws, port) {
      const expires = now() + sessionMs;
      return `${cookieName(ws, port)}=${expires}.${sign('session', ws, port, expires)}; Path=/${ws}/${port}; ` +
        `HttpOnly; SameSite=Lax; Max-Age=${Math.round(sessionMs / 1000)}${secure ? '; Secure' : ''}`;
    },

    // Does the Cookie header carry a valid session for this workspace and port?
    allows(header, ws, port) {
      const prefix = `${cookieName(ws, port)}=`;
      return String(header || '').split(';').some((part) => {
        const text = part.trim();
        if (!text.startsWith(prefix)) return false;
        const [expires, signature] = text.slice(prefix.length).split('.');
        return !!signature && Number(expires) > now() && equal(signature, sign('session', ws, port, expires));
      });
    }
  };
}

module.exports = { createAccess, cookieName };
