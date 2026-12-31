'use strict';
/*
 * The timer behind everything that runs on a rhythm: automations (modules/automations) and the
 * cycles of a company (modules/orchestration/company). One timer looks at every item; an item
 * has a `trigger` (schedule or interval, see automations/model.js) and the clock keeps its
 * `nextRun` and `lastSlot`.
 *
 * Of several slots that passed only the latest counts, and only for an hour: a server that was
 * down longer does not make up for what it missed, it says so.
 */
const { nextDue } = require('../automations/model');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const timed = (a) => a.trigger.type === 'schedule' || a.trigger.type === 'interval';

// ctx: { name (for the log), now(), tickMs, items() -> iterable, active(item) -> boolean,
//        save(), changed(item): its times were set, due(item, source), missed(item, source, at),
//        each(at): also on every tick, defer(item, at) -> until when a due slot waits, or null }
function createClock({ name, now, tickMs, items, active, save, changed, due, missed, each = () => {}, defer = () => null }) {
  let timer = null, closed = false, lastTick = now();

  function next(a, at) {
    if (!active(a) || !timed(a)) return null;
    // After the clock moves back, the slot that already ran must not run again.
    const done = a.trigger.type === 'schedule' && a.lastSlot > at && a.lastSlot - at < DAY ? a.lastSlot : at;
    return nextDue(a.trigger, done);
  }

  // Handle everything that is due: run it once, or say that it was missed.
  function tick() {
    const at = now();
    const wentBack = at < lastTick - 60000;
    lastTick = at;
    for (const a of items()) {
      if (!active(a) || !timed(a)) continue;
      if (wentBack || !a.nextRun) {
        delete a.deferred;
        a.nextRun = next(a, at);
        save();
        changed(a);
      }
      if (!a.nextRun || a.nextRun > at) continue;
      const wait = defer(a, at);
      if (wait) {
        a.deferred = a.deferred || a.nextRun;
        a.nextRun = wait;
        save();
        changed(a);
        continue;
      }
      const deferred = a.deferred;
      if (deferred) delete a.deferred;
      // Several slots may have passed: only the latest matters, and only for an hour.
      let latest;
      if (deferred && at - a.nextRun <= HOUR) latest = at;
      else if (a.trigger.type === 'interval') {
        const period = a.trigger.minutes * 60000;
        latest = a.nextRun + Math.floor((at - a.nextRun) / period) * period;
        if (at - latest > HOUR) latest = null;
      } else {
        latest = nextDue(a.trigger, Math.max(a.nextRun, at - HOUR) - 1);
        if (latest === null || latest > at) latest = null;
      }
      const wanted = a.nextRun;
      const source = a.trigger.type;
      a.lastSlot = latest === null ? at : latest;
      a.nextRun = source === 'interval' && latest !== null ? latest + a.trigger.minutes * 60000 : next(a, at);
      save();
      if (latest === null) missed(a, source, wanted);
      else {
        changed(a);
        due(a, source);
      }
    }
    each(at);
  }

  function untilNext() {
    let soonest = Infinity;
    for (const a of items()) if (active(a) && a.nextRun) soonest = Math.min(soonest, a.nextRun);
    return Math.max(200, Math.min(tickMs, soonest - now()));
  }

  function arm(delay = untilNext()) {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(() => {
      try { tick(); } catch (e) { console.error(`[${name}] ${String((e && e.message) || e).slice(0, 300)}`); }
      arm();
    }, delay).unref();
  }

  return {
    next, tick, arm,
    // A new trigger, or switched on or off: counted from now.
    reset(a) {
      a.lastSlot = undefined;
      delete a.deferred;
      a.nextRun = next(a, now());
    },
    close() {
      closed = true;
      clearTimeout(timer);
    }
  };
}

module.exports = { createClock, timed, HOUR };
