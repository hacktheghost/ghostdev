// Things of another machine are named <id>@<machine> in this page: "gw-ab12cd34-1@mk3v9x2pq".
// The server knows nothing of that: here a request is pointed at the machine its ids name, with
// the ids as they are there, and what comes back gets the suffix. Pure: runs under node.
const REMOTE = /^(.+)@(m[a-z0-9]{8})$/;
const MACHINE = /^m[a-z0-9]{8}$/;

/** The machine an id belongs to, or null for one of this server's. */
export const machineOf = (id) => (typeof id === 'string' && REMOTE.exec(id)?.[2]) || null;
/** The id as its own machine writes it. */
export const localId = (id) => (typeof id === 'string' && REMOTE.exec(id)?.[1]) || id;
export const remoteId = (id, machine) => (typeof id === 'string' && id ? `${id}@${machine}` : id);

// Parameters that hold ids. Everything else (paths, names, text) may contain anything.
const KEYS = ['id', 's', 'ws', 'workspaceId', 'project', 'projectId', 'parentId', 'groupId', 'session', 'agent', 'ids', 'request'];
// As in server/modules/machines/shared.js; the server decides, this only says it sooner.
const SHARED = new Set(['sessions', 'workspaces', 'projects', 'notices', 'stats', 'shells', 'git', 'chat', 'checks', 'checkpoints', 'timeline', 'harness', 'pastes', 'drops', 'agents']);

const plain = (v) => !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function strip(params, found) {
  if (!plain(params)) return params;
  const out = { ...params };
  if (MACHINE.test(out.machine || '')) { found.add(out.machine); delete out.machine; }
  for (const key of KEYS) {
    const value = out[key];
    for (const id of Array.isArray(value) ? value : [value]) if (machineOf(id)) found.add(machineOf(id));
    if (Array.isArray(value)) out[key] = value.map(localId);
    else if (value !== undefined) out[key] = localId(value);
  }
  return out;
}

/**
 * Where a request goes: null for this server, otherwise { machine, call, shared, query, body }
 * with the query that takes it there through api/machines/call.
 */
export function route(path, query, body) {
  const [name, inPath] = String(path).replace(/^\/+/, '').replace(/^api\//, '').split('?');
  if (name.split('/')[0] === 'machines') return null;
  const found = new Set();
  const params = strip({ ...(inPath ? Object.fromEntries(new URLSearchParams(inPath)) : {}), ...query }, found);
  const sent = strip(body, found);
  if (!found.size) return null;
  const [machine] = found;
  return { machine, call: name, shared: found.size === 1 && SHARED.has(name.split('/')[0]), query: { ...params, machine, call: '/' + name }, body: sent };
}

const each = (value, fn) => (Array.isArray(value) ? value.map(fn) : fn(value));
function tag(object, keys, machine) {
  if (!plain(object)) return object;
  const out = { ...object };
  for (const key of keys) if (key in out) out[key] = each(out[key], (id) => remoteId(id, machine));
  return out;
}
const session = (s, m) => tag(s, ['name', 'workspaceId'], m);
const workspace = (w, m) => tag(w, ['id', 'projectId', 'parentId', 'groupId', 'sessions', 'session'], m);
const project = (p, m) => tag(p, ['id'], m);
const notice = (n, m) => tag(n, ['id', 'workspaceId', 'session'], m);
// Runs, checkpoints and events say what they are about at any depth.
const ABOUT = ['ws', 'workspaceId', 'project', 'projectId', 'session'];
function about(value, m, depth = 0) {
  if (Array.isArray(value)) return depth > 4 ? value : value.map((v) => about(v, m, depth + 1));
  if (!plain(value) || depth > 4) return value;
  const out = tag(value, ABOUT.filter((k) => typeof value[k] === 'string'), m);
  for (const [key, inner] of Object.entries(out)) if (inner && typeof inner === 'object') out[key] = about(inner, m, depth + 1);
  return out;
}

/** What `call` answered, with the ids this page uses. */
export function mapAnswer(call, data, machine) {
  const [area, what] = call.split('/');
  if (area === 'sessions') return Array.isArray(data) ? data.map((s) => session(s, machine)) : what === 'rename' ? session(data, machine) : data;
  if (area === 'workspaces') return each(data, (w) => workspace(w, machine));
  if (area === 'projects') return each(data, (p) => project(p, machine));
  if (area === 'notices') return each(data, (n) => notice(n, machine));
  if (area === 'pastes') return tag(data, ['id'], machine);
  if (area === 'drops') return what ? tag(data, ['id'], machine) : { ...data, requests: (data?.requests || []).map((r) => tag(r, ['id', 'session', 'workspaceId'], machine)), offers: (data?.offers || []).map((o) => tag(o, ['id', 'session', 'workspaceId'], machine)) };
  if (area === 'timeline' || area === 'checks' || area === 'checkpoints') return about(data, machine);
  if (area === 'harness') return tag(data, ['project'], machine);
  return data;
}

/** The data of an event of that machine, the same way. */
export function mapEvent(type, data, machine) {
  if (type === 'sessions') return (Array.isArray(data) ? data : data?.sessions || []).map((s) => session(s, machine));
  if (type === 'workspace') return workspace(data?.workspace || data, machine);
  if (type === 'project') return project(data?.project || data, machine);
  if (type === 'workspace-removed' || type === 'project-removed') return tag(data, ['id'], machine);
  if (type === 'notice') return notice(data, machine);
  if (type === 'chat') return tag(data, ['s'], machine);
  return about(data, machine);
}

/** At most `each` at a time per machine and `all` together: the browser has six connections. */
export function createLimiter({ perMachine = 2, all = 3 } = {}) {
  const running = new Map();
  let total = 0, waiting = [];
  const free = (m) => total < all && (running.get(m) || 0) < perMachine;
  function next() {
    const i = waiting.findIndex((w) => free(w.machine));
    if (i < 0) return;
    const [{ machine, start }] = waiting.splice(i, 1);
    total += 1;
    running.set(machine, (running.get(machine) || 0) + 1);
    start();
    next();
  }
  return (machine, fn) => new Promise((resolve, reject) => {
    const done = () => { total -= 1; running.set(machine, running.get(machine) - 1); next(); };
    waiting.push({ machine, start: () => { Promise.resolve().then(fn).finally(done).then(resolve, reject); } });
    next();
  });
}
