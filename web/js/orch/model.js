// Pure logic behind the orchestration views: the board, fan-out comparison, messages and
// automation triggers. No DOM, no imports; unit-tested with `node --test`.

export const STATUSES = ['todo', 'doing', 'blocked', 'review', 'done'];
export const LIMITS = { title: 200, body: 8000, note: 2000, deps: 20, message: 4000, variantsMin: 2, variantsMax: 8, name: 60, promptBytes: 64 * 1024 };

const byCreated = (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id));

// ---- board ----

// Tasks per column, oldest first; finished ones newest first so what just landed is on top.
export function columnsOf(tasks, match = () => true) {
  const out = Object.fromEntries(STATUSES.map((s) => [s, []]));
  for (const task of tasks) if (out[task.status] && match(task)) out[task.status].push(task);
  for (const status of STATUSES) out[status].sort(byCreated);
  out.done.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || byCreated(a, b));
  return out;
}

// Would `id` depending on `dep` close a loop? `id` is null for a task not created yet.
export function wouldCycle(tasks, id, dep) {
  if (!id) return false;
  if (dep === id) return true;
  const seen = new Set();
  const queue = [dep];
  while (queue.length) {
    const next = queue.pop();
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(tasks.get(next)?.dependsOn || []));
  }
  return false;
}

export const unfinishedDeps = (tasks, task) => (task.dependsOn || []).filter((id) => tasks.has(id) && tasks.get(id).status !== 'done');

export function neighbourStatus(status, step) {
  const at = STATUSES.indexOf(status);
  const next = at + step;
  return at < 0 || next < 0 || next >= STATUSES.length ? null : STATUSES[next];
}

// Why a move would be refused, so it can be said before asking the server. The server has
// the last word; this only mirrors its rules.
export function moveRefusal(tasks, task, status) {
  if (status === task.status) return null;
  if (['doing', 'review', 'done'].includes(status)) {
    const waiting = unfinishedDeps(tasks, task);
    if (waiting.length) return { reason: 'dependencies', ids: waiting };
  }
  if (status === 'done' && task.gate === 'human') return { reason: 'gate' };
  return null;
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/*
 * Someone else saved while the user was editing. `base` is what the edit started from,
 * `mine` what the form holds and `theirs` the newer version. Fields the user did not touch
 * take the newer value; touched ones keep the user's, and are reported when the newer
 * version changed them too.
 */
export function mergeEdit(base, mine, theirs, fields) {
  const values = {};
  const clashes = [];
  for (const field of fields) {
    const touched = !sameValue(mine[field], base[field]);
    if (!touched) { values[field] = theirs[field]; continue; }
    values[field] = mine[field];
    if (!sameValue(theirs[field], base[field]) && !sameValue(theirs[field], mine[field])) clashes.push(field);
  }
  return { values, clashes };
}

export const changedFields = (base, mine, fields) => fields.filter((f) => !sameValue(base[f], mine[f]));

// ---- fan-out ----

// The server names member N "<group> <N> <agent>"; the group name defaults to the first line
// of the prompt, cut to 40 characters.
export function groupName(name, prompt) {
  const own = String(name || '').replace(/\s+/g, ' ').trim();
  if (own) return own;
  const first = Array.from(String(prompt || '').trim().split('\n')[0].replace(/\s+/g, ' '));
  return first.length <= 40 ? first.join('') : first.slice(0, 39).join('') + '…';
}

export const memberNames = (name, variants) => variants.map((v, i) => `${name} ${i + 1} ${v.agent}`);

// The server cleans the branch the same way for every name, then adds -2, -3 when taken.
export function firstFree(name, taken) {
  for (let i = 1; i < 1000; i++) {
    const candidate = i === 1 ? name : `${name}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return name;
}

export function fanoutProblem({ project, prompt, variants, name }) {
  if (!project) return { field: 'project', key: 'or_needProject' };
  if (!String(prompt || '').trim()) return { field: 'prompt', key: 'or_needPrompt' };
  if (new TextEncoder().encode(prompt).length > LIMITS.promptBytes) return { field: 'prompt', key: 'or_promptTooLong' };
  if (Array.from(String(name || '')).length > LIMITS.name) return { field: 'name', key: 'or_nameTooLong' };
  if (variants.length < LIMITS.variantsMin || variants.length > LIMITS.variantsMax) return { field: 'variants', key: 'or_variantCount' };
  return null;
}

/*
 * Which member changed which file. `summaries` is [{id, files:[{path,status,insertions,
 * deletions,binary}]}]; a member whose comparison failed has `files: null`.
 */
export function compareMatrix(summaries) {
  const files = new Map();
  for (const { id, files: list } of summaries) {
    for (const file of list || []) {
      let row = files.get(file.path);
      if (!row) files.set(file.path, row = { path: file.path, touched: new Map() });
      row.touched.set(id, file);
    }
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function totalsOf(files) {
  const out = { files: 0, insertions: 0, deletions: 0 };
  for (const f of files || []) {
    out.files += 1;
    out.insertions += f.insertions || 0;
    out.deletions += f.deletions || 0;
  }
  return out;
}

// Both sides made the same change to a file (same lines added and removed).
export function sameChange(a, b) {
  if (!a || !b || a.tooLarge || b.tooLarge || a.binary || b.binary) return false;
  const shape = (diff) => JSON.stringify([diff.status, diff.newMode, (diff.hunks || []).map((h) => [h.oldStart, h.newStart, h.lines.map((l) => [l.t, l.text])])]);
  return shape(a) === shape(b);
}

// The last lines of a terminal screen that say something.
export function lastLines(text, count = 8) {
  const lines = String(text || '').replace(/\s+$/, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < count; i--) {
    if (!lines[i] && (!out.length || !out[0])) continue;
    out.unshift(lines[i]);
  }
  return out.join('\n').replace(/^\n+/, '');
}

// How long a member has been working: up to now while it works, up to the moment it stopped
// afterwards. `since` is when its terminal entered the current state (epoch seconds or ms).
export function elapsedMs({ created, state, since, now }) {
  if (!created) return null;
  const stopped = ['input', 'done', 'error', 'shell'].includes(state) && since;
  const end = stopped ? (since < 1e12 ? since * 1000 : since) : now;
  return Math.max(0, end - created);
}

// ---- messages ----

export const toHuman = (m) => m.recipients.some((r) => r.id === 'human');
export const unreadForHuman = (m) => m.recipients.some((r) => r.id === 'human' && !r.readAt);

// What happened to a message sent to agents: queued until typed into their terminal (delivered),
// then read. Some agents never report reading, so delivered can be where it ends.
export function deliveryState(message, only) {
  const list = message.recipients.filter((r) => r.id !== 'human' && (!only || r.id === only));
  const total = list.length;
  if (!total) return null;
  const read = list.filter((r) => r.readAt).length;
  const delivered = list.filter((r) => r.deliveredAt || r.readAt).length;
  const latest = (time) => Math.max(0, ...list.map((r) => time(r) || 0)) || null;
  const state = read === total ? 'read' : delivered === total ? 'delivered' : delivered ? 'partial' : 'queued';
  // One read from the inbox was never typed: its read time is when it arrived.
  return { state, total, delivered, read, at: latest(state === 'read' ? (r) => r.readAt : (r) => r.deliveredAt || r.readAt) };
}

export const inThread = (message, thread) => thread === 'all' || message.from === thread || message.recipients.some((r) => r.id === thread);

export function threadMessages(messages, project, thread) {
  return messages.filter((m) => m.project === project && inThread(m, thread))
    .sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
}

/*
 * The threads of a project: everyone first, then each active workspace and each archived or
 * deleted one that has messages. Ordered by the latest message.
 */
export function threadList(messages, workspaces, project) {
  const own = messages.filter((m) => m.project === project);
  const summarize = (id, list) => ({
    id,
    last: list.reduce((a, m) => (!a || m.createdAt > a.createdAt ? m : a), null),
    unread: list.filter(unreadForHuman).length,
    queued: list.filter((m) => m.recipients.some((r) => r.id === id && !r.deliveredAt && !r.readAt)).length,
  });
  const ids = new Set(workspaces.filter((w) => w.projectId === project && w.status !== 'archived').map((w) => w.id));
  for (const m of own) {
    if (m.from !== 'human') ids.add(m.from);
    for (const r of m.recipients) if (r.id !== 'human') ids.add(r.id);
  }
  const rows = [...ids].map((id) => summarize(id, own.filter((m) => inThread(m, id))));
  rows.sort((a, b) => (b.last?.createdAt || 0) - (a.last?.createdAt || 0));
  return [summarize('all', own), ...rows];
}

// ---- automations ----

const num = (text, min, max) => (/^\d{1,2}$/.test(text) && +text >= min && +text <= max ? +text : null);
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const dayNumber = (text) => {
  const at = DAY_NAMES.indexOf(text.toLowerCase());
  return at >= 0 ? at : num(text, 0, 7);
};

// A readable shape for the common cron expressions; anything else stays as written.
export function describeCron(cron) {
  const raw = { kind: 'raw', cron: String(cron || '').trim() };
  const parts = raw.cron.split(/\s+/);
  if (parts.length !== 5) return raw;
  const [minute, hour, day, month, weekday] = parts;
  if (month !== '*') return raw;
  const everyDay = day === '*' && weekday === '*';
  const step = (text) => (/^\*\/\d{1,2}$/.test(text) ? +text.slice(2) : null);
  if (everyDay && hour === '*') {
    if (minute === '*') return { kind: 'everyMinutes', n: 1 };
    if (step(minute)) return { kind: 'everyMinutes', n: step(minute) };
  }
  const m = num(minute, 0, 59);
  if (m === null) return raw;
  if (everyDay && hour === '*') return { kind: 'hourly', minute: m };
  if (everyDay && step(hour)) return { kind: 'everyHours', n: step(hour), minute: m };
  const h = num(hour, 0, 23);
  if (h === null) return raw;
  if (everyDay) return { kind: 'daily', hour: h, minute: m };
  if (day === '*') {
    if (/^(1-5|mon-fri)$/i.test(weekday)) return { kind: 'weekdays', hour: h, minute: m };
    const days = weekday.split(',').map(dayNumber);
    if (days.every((d) => d !== null)) return { kind: 'weekly', days: [...new Set(days.map((d) => d % 7))], hour: h, minute: m };
    return raw;
  }
  const d = num(day, 1, 31);
  if (d !== null && weekday === '*') return { kind: 'monthly', day: d, hour: h, minute: m };
  return raw;
}

export const describeInterval = (minutes) => (minutes % 1440 === 0 ? { unit: 'day', n: minutes / 1440 }
  : minutes % 60 === 0 ? { unit: 'hour', n: minutes / 60 } : { unit: 'minute', n: minutes });

// The event names of a webhook filter as typed, commas or spaces between them: { events, bad }.
// `bad` holds what the server would refuse (see cleanTrigger in server/modules/automations/model.js).
export function parseHookEvents(text) {
  const names = [...new Set(String(text || '').toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  return { events: names.filter((n) => /^[a-z][a-z0-9_.-]{0,49}$/.test(n)), bad: names.filter((n) => !/^[a-z][a-z0-9_.-]{0,49}$/.test(n)) };
}

// The address a sender posts to: the API under the page's own address, whatever prefix it has.
export const hookAddress = (path, base) => new URL('api/' + String(path).replace(/^\/+/, ''), base).href;

// How often a forge trigger asks, and what it last said: 'error', 'waiting' (never asked) or 'ok'.
export const forgeState = (automation) => (automation?.forge?.error ? 'error' : automation?.forge?.checkedAt ? 'ok' : 'waiting');
