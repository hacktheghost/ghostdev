'use strict';
// The steps of one session, in the order they appeared. Every change gets the next version
// number, kept on the step as `rev`, so "what is new since version N" is one comparison.

const REF = Symbol('ref'); // on a step: where it came from, for the detail route; never sent

function createLog({ max = 5000 } = {}) {
  const steps = [];
  const byId = new Map();
  const log = {
    steps, version: 0, seq: 0, dropped: 0, turn: 0,
    // Session-wide facts the transcript carries.
    meta: { title: null, model: null, permissionMode: null, costUsd: null },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, responses: 0 },
    get: (id) => byId.get(id) || null,
    add(step, ref) {
      let id = step.id;
      for (let n = 2; byId.has(id); n++) id = `${step.id}~${n}`;
      step.id = id;
      step.seq = ++log.seq;
      step.rev = ++log.version;
      step.turn = log.turn;
      step[REF] = ref || {};
      steps.push(step);
      byId.set(id, step);
      if (steps.length > max) {
        byId.delete(steps.shift().id);
        log.dropped++;
      }
      return step;
    },
    touch(step) {
      step.rev = ++log.version;
      return step;
    }
  };
  return log;
}

module.exports = { createLog, REF };
