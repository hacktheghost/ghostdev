'use strict';
// Crews on a machine that is short of something (lib/guard, docs/machine-guard.md): the guard
// learns who leads whom and what waits; leads hear that they should not hand out more; and what
// waited goes on when there is room again.
const { clip } = require('./common');

const TOLD_MS = 10 * 60 * 1000; // a lead hears it once per incident, and not again within this

const TEXT = {
  contain: (why) => `The machine is under pressure (${why}). Do not delegate or spawn now, and start no builds or full test suites: finish what is open. What you delegate meanwhile is queued and starts by itself when there is room.`,
  over: 'The machine has recovered: delegate and build as usual. Heavy commands still go through: ghostdev run-heavy -- <command>'
};

// ctx: { app, crews, missions, dispatch }
function createPressure({ app, crews, missions, dispatch }) {
  const { machine } = app;
  let level = 'normal', paused = false;
  const told = new Map();       // mission -> when
  const waitingFor = new Map(); // delegation id -> why the machine did not take it

  const open = () => missions.all().filter(missions.isOpen);
  machine.provide({
    owner(workspaceId) {
      const m = missions.all().filter((x) => missions.entryOf(x, workspaceId)).sort((a, b) => Number(missions.isOpen(b)) - Number(missions.isOpen(a)) || b.createdAt - a.createdAt)[0];
      if (!m) return null;
      const crew = crews.peek(m.crew);
      return { crew: m.crewName, crewId: m.crew, mission: m.id, name: missions.entryOf(m, workspaceId).name, lead: m.lead === workspaceId, paused: !!(crew && crew.paused), leaving: missions.parts.release.releasing(workspaceId) };
    },
    queue: () => open().flatMap((m) => m.delegations.filter((d) => d.state === 'queued').map((d) => ({
      kind: 'delegation', id: d.id, mission: m.id, crew: m.crewName, name: d.name, title: d.title, since: d.createdAt, why: waitingFor.get(d.id) || null
    })))
  });

  const off = machine.onChange((now) => {
    const from = level;
    level = now.level;
    const hard = (l) => l === 'contain' || l === 'emergency';
    if (hard(level) && !hard(from) && now.mode === 'on') {
      const why = require('../../lib/guard/levels').sayReasons(now.reasons);
      for (const m of open()) {
        if (!m.lead || Date.now() - (told.get(m.id) || -Infinity) < TOLD_MS) continue;
        told.set(m.id, Date.now());
        missions.send(m, 'human', m.lead, TEXT.contain(clip(why, 200)), 'crew.machine', { state: 'contain', reasons: now.reasons.slice(0, 3).map(({ code, params }) => ({ code, params })) });
      }
    } else if (!hard(level) && hard(from)) {
      for (const m of open()) if (m.lead && told.has(m.id)) missions.send(m, 'human', m.lead, TEXT.over, 'crew.machine', { state: 'over' });
      told.clear();
    }
    if (now.paused !== paused) {
      paused = now.paused;
      for (const m of open()) missions.emit(m);
    }
    dispatch.kick();
  });
  // Memory comes back without anybody saying so.
  const again = setInterval(() => {
    const queued = new Set(open().flatMap((m) => m.delegations.filter((d) => d.state === 'queued').map((d) => d.id)));
    for (const id of [...waitingFor.keys()]) if (!queued.has(id)) waitingFor.delete(id);
    if (waitingFor.size) dispatch.kick();
  }, 10000);
  again.unref();
  app.events.on('shutdown', () => { off(); clearInterval(again); });

  return {
    // Whether the machine takes the agent of a delegation now. Changes nothing.
    fits(d, agent) {
      const answer = machine.as({ kind: 'delegation', force: !!d.anyway }, () => machine.admit({ kind: 'delegation', agent }));
      if (answer.ok) waitingFor.delete(d.id); else waitingFor.set(d.id, { code: answer.code, message: answer.message, params: answer.params });
      return answer;
    },
    // It was refused at the last moment, while it was being started.
    refused(d, e) { waitingFor.set(d.id, { code: e.extra.code, message: e.message, params: e.extra.params || {} }); },
    why: (d) => waitingFor.get(d.id) || null
  };
}

const isMachine = (e) => /^machine\./.test((e && e.extra && e.extra.code) || '');

module.exports = { createPressure, isMachine };
