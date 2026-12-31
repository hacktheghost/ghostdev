'use strict';
// An incident on Telegram, when ghostdev-telegram runs: one message, edited while it lasts.
// Only a bot that keeps what it sent can edit (docs/design/telegram-reports-v2.md, `update`);
// with an older one there is one message at the start, one if it becomes an emergency, and one
// when it is over.
const fs = require('fs');
const P = require('path');
const { botStatus, writeRequest, newRequestId } = require('../telegram-notify/outbox');
const { logLimited } = require('../../lib/util');
const { sayReasons } = require('../../lib/guard/levels');

const EDIT_MS = 30000; // between two edits of the same phase
const TEXT = {
  en: { contain: 'The machine is under pressure', emergency: 'The machine is about to run out of resources', recovered: 'The machine has recovered',
    containBody: 'Nothing new is started until it is better.', emergencyBody: 'Missions are paused and agents are being frozen, one by one. No work is lost.', watchBody: 'The guard only watches.',
    recoveredBody: (min) => `It lasted ${min} min. Agents start again; what was frozen goes on one by one.`, frozen: (n) => `Frozen now: ${n}` },
  es: { contain: 'La máquina está bajo presión', emergency: 'La máquina está a punto de quedarse sin recursos', recovered: 'La máquina se ha recuperado',
    containBody: 'No se inicia nada nuevo hasta que mejore.', emergencyBody: 'Las misiones están en pausa y se congelan agentes, uno a uno. No se pierde trabajo.', watchBody: 'La protección solo observa.',
    recoveredBody: (min) => `Duró ${min} min. Los agentes vuelven a iniciarse; lo congelado continúa uno a uno.`, frozen: (n) => `Congeladas ahora: ${n}` }
};

function createTelegramReport({ stateDir, env = {}, now = Date.now, status = botStatus, write = writeRequest, edits = () => fs.existsSync(P.join(__dirname, '..', 'telegram-notify', 'hub.js')) }) {
  const T = /^es/i.test(env.GHOSTDEV_TELEGRAM_LANG || env.LANG || '') ? TEXT.es : TEXT.en;
  let open = null; // { id, phase, why, startedAt, editedAt, frozen }
  let chain = Promise.resolve();

  const bodyOf = (o, acting) => [o.why, acting ? T[`${o.phase}Body`] : T.watchBody, o.frozen ? T.frozen(o.frozen) : null].filter(Boolean).join('\n');
  async function send({ level, title, text, target = null }) {
    if (!(await status(stateDir)).running) return null;
    const id = newRequestId();
    // The title is also the first line of the text for a bot that only knows text.
    const v2 = edits();
    await write(stateDir, Object.assign({ id, createdAt: now(), workspaceId: null, workspaceName: '', projectName: '', session: null, files: [], text: v2 ? text : `${title}\n${text}` },
      v2 ? { v: 2, kind: target ? 'update' : 'notify', category: 'task', level, title } : {}, target ? { target } : {}));
    return id;
  }
  const queue = (fn) => { chain = chain.then(fn).catch((e) => logLimited('guard-telegram', e)); return chain; };

  return {
    // The guard said something: { phase: contain | emergency | recovered, state, acting }
    tell({ phase, state, incident, acting }) {
      return queue(async () => {
        if (phase === 'recovered') {
          if (!open) return;
          const text = T.recoveredBody(Math.max(1, Math.round((now() - open.startedAt) / 60000)));
          const target = edits() ? open.id : null;
          open = null;
          await send({ level: 'success', title: T.recovered, text, target });
          return;
        }
        const before = open;
        open = { id: before && before.id, phase, acting, why: sayReasons(state.reasons), startedAt: before ? before.startedAt : (incident && incident.startedAt) || now(), editedAt: now(), frozen: before ? before.frozen : 0 };
        const id = await send({ level: phase === 'emergency' ? 'error' : 'warning', title: T[phase], text: bodyOf(open, acting), target: before && edits() ? before.id : null });
        if (!open.id) open.id = id;
        if (!open.id) open = null; // nobody was there to send it
      });
    },
    // It goes on: the same message, now and then.
    changed({ frozen, reasons }) {
      return queue(async () => {
        if (!open || !edits() || frozen === open.frozen || now() - open.editedAt < EDIT_MS) return;
        Object.assign(open, { frozen, editedAt: now(), why: sayReasons(reasons) || open.why });
        await send({ level: open.phase === 'emergency' ? 'error' : 'warning', title: T[open.phase], text: bodyOf(open, open.acting), target: open.id });
      });
    }
  };
}

module.exports = { createTelegramReport };
