'use strict';
/*
 * "Show in folder" in the desktop application. The page may not name a path to the shell: it asks
 * for a ticket here, where the path is checked, and hands that to the shell, which trades it for
 * the path at GET /api/local/reveal (gateway.js). A ticket works once, for a short time.
 */
const fs = require('fs');
const crypto = require('crypto');
const { HttpError } = require('./http');
const { allows } = require('./roots');

const TICKET_MS = 15 * 1000;
const MAX_TICKETS = 100;

function createReveal({ cfg, now = Date.now }) {
  const tickets = new Map(); // ticket -> { path, until }
  const sweep = () => { for (const [ticket, { until }] of tickets) if (until <= now()) tickets.delete(ticket); };
  return {
    // Only behind the gateway is there a shell on this machine to show anything.
    enabled: !!cfg.webRoot,
    // path: absolute. What it is, links resolved, has to be in an allowed folder.
    async issue(path) {
      if (!cfg.webRoot) throw new HttpError(409, 'only the desktop application can show a file in its folder', { code: 'reveal.off', params: {} });
      const real = await fs.promises.realpath(path);
      if (!allows(cfg, real)) throw new HttpError(403, 'outside the allowed folders', { code: 'fs.outsideRoot', params: {} });
      sweep();
      if (tickets.size >= MAX_TICKETS) throw new HttpError(429, 'too many requests', { code: 'reveal.busy', params: {} });
      const ticket = crypto.randomBytes(24).toString('hex');
      tickets.set(ticket, { path: real, until: now() + TICKET_MS });
      return { ticket };
    },
    // -> the path, or null.
    take(ticket) {
      sweep();
      const found = tickets.get(ticket);
      tickets.delete(ticket);
      return found ? found.path : null;
    }
  };
}

module.exports = { createReveal, TICKET_MS };
