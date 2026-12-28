export function createEmitter() {
  const topics = new Map();
  return {
    on(type, fn) {
      if (!topics.has(type)) topics.set(type, new Set());
      topics.get(type).add(fn);
      return () => topics.get(type)?.delete(fn);
    },
    emit(type, payload) {
      for (const fn of [...(topics.get(type) || [])]) {
        // One failing listener must not stop the others.
        try { fn(payload); } catch (e) { console.error(e); }
      }
    },
  };
}

// Coalesces repaint work: every job runs at most once per frame.
const jobs = new Set();
let queued = false;
function flush() {
  queued = false;
  const run = [...jobs];
  jobs.clear();
  for (const job of run) {
    try { job(); } catch (e) { console.error(e); }
  }
}
export function schedule(job) {
  jobs.add(job);
  if (queued) return;
  queued = true;
  // Hidden pages get no animation frames.
  if (document.hidden) setTimeout(flush, 0);
  else requestAnimationFrame(flush);
}
