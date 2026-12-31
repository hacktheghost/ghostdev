// Pure rules of the crew views (runs under node). Everything drawn comes from a Row field, a
// delegation or an activity entry; what the server does not know stays unknown here.

export const MISSION_OPEN = ['planning', 'running', 'review'];
export const isOpenMission = (m) => MISSION_OPEN.includes(m?.status);

// Row.state -> how it is drawn. `tone` picks the mark, never an invented activity.
const TONES = {
  'not-started': 'pending', starting: 'starting', busy: 'work', permission: 'attention', waiting: 'idle',
  background: 'background', finished: 'done', quiet: 'quiet', error: 'error', ended: 'off', released: 'released', archived: 'off', removed: 'off',
};

// Rows do not say whether a turn ended; the member's session does (`sessionKey`, the key the
// sidebar draws it by), so both say "Finished" for the same terminal.
const CAN_HAVE_ENDED = ['waiting', 'quiet', 'ended'];

export function stateView(row, sessionKey) {
  let state = row && Object.prototype.hasOwnProperty.call(TONES, row.state) ? row.state : null;
  if (sessionKey === 'done' && CAN_HAVE_ENDED.includes(state)) state = 'finished';
  // Hooks report what the agent does; a screen reading is a weaker guess; "activity" only sees output.
  const weak = row?.stateSource === 'screen' ? 'screen' : row?.stateSource === 'activity' ? 'activity' : null;
  return { state, key: 'or_cs_' + (state ? state.replace('-', '_') : 'unknown'), tone: state ? TONES[state] : 'unknown', weak: state ? weak : null };
}

/** The tool in use, only when hooks say so; null draws nothing (not "no tool"). */
export const toolView = (row) => (row?.toolSource === 'hooks' && row.tool?.name ? row.tool : null);

/** Last activity: when, and whether it is only terminal output. */
export const activityView = (row) => (row?.lastActivityAt && row.lastActivitySource
  ? { at: row.lastActivityAt, weak: row.lastActivitySource === 'terminal' } : null);

/** What a card shows of the latest message to its member: the first line that says something, cut to fit. */
export function messagePreview(entry, max = 160) {
  const line = String(entry?.text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
}

export const rowKey = (row) => row.ws || 'm:' + row.member;

const WAITING = ['pending', 'queued', 'starting'];

/*
 * What a card says about an agent nobody needs any more, or null: { kind, at, rule, by, dirty }.
 * 'released': its session is closed; 'closes': it will be, at `at`; 'idle': it is not, by the
 * crew's setting. Nothing while its work goes on: the state says that.
 */
export function useView(row) {
  if (!row?.ws) return null;
  if (row.released) return { kind: 'released', at: row.released.at, rule: row.released.rule, by: row.released.by, dirty: row.released.uncommitted || 0 };
  if (row.releaseAt) return { kind: 'closes', at: row.releaseAt };
  return row.idleSince && row.releaseHold === 'never' ? { kind: 'idle', at: row.idleSince } : null;
}
/** What the first hour of a server says of one crew to say: { soon: [{ name, at }], later: how many whose work is not finished }. */
export function outlook(crew) {
  const soon = crew.agents.filter((a) => a.at).sort((a, b) => a.at - b.at);
  return { soon, later: crew.agents.filter((a) => !a.at && a.hold !== 'never').length };
}

/** What can be done about its session: 'release', 'wake' or null. The lead of an open mission stays. */
export function sessionAction(row, mission) {
  if (!row?.ws || row.state === 'archived' || row.state === 'removed' || row.state === 'starting') return null;
  if (row.released) return 'wake';
  return row.session && !(row.lead && isOpenMission(mission)) ? 'release' : null;
}

/*
 * The delegation tree. A line between two cards means a delegation: from Row.parent, or (dashed)
 * from a delegation that has not started yet. Members nobody has asked for yet have no line.
 */
export function buildTree(mission) {
  const rows = mission?.members || [];
  const nodes = new Map(rows.map((row) => [rowKey(row), { key: rowKey(row), row, children: [], waiting: null }]));
  const byWs = new Map(rows.filter((r) => r.ws).map((r) => [r.ws, nodes.get(rowKey(r))]));
  const roots = [];
  const placed = new Set();
  for (const node of nodes.values()) {
    const parent = node.row.parent && byWs.get(node.row.parent);
    if (parent && parent !== node) { parent.children.push(node); placed.add(node.key); }
    else if (node.row.ws || node.row.lead) { roots.push(node); placed.add(node.key); }
  }
  const ghosts = [];
  for (const d of mission?.delegations || []) {
    const parent = WAITING.includes(d.state) && byWs.get(d.from);
    if (!parent || (d.to && byWs.has(d.to))) continue;
    const node = d.member ? nodes.get('m:' + d.member) : null;
    if (node && !placed.has(node.key)) {
      node.waiting = d;
      parent.children.push(node);
      placed.add(node.key);
    } else if (!node && !(d.member && rows.some((r) => r.member === d.member))) {
      const ghost = { key: 'd:' + d.id, row: null, ghost: d, children: [], waiting: d };
      parent.children.push(ghost);
      ghosts.push(ghost);
    }
  }
  roots.sort((a, b) => Number(b.row.lead) - Number(a.row.lead));
  return { roots, unstarted: [...nodes.values()].filter((n) => !placed.has(n.key)) };
}

/** Depth-first list with each node's level, for drawing. */
export function flattenTree(roots) {
  const out = [];
  const seen = new Set();
  const walk = (node, level, parent) => {
    if (seen.has(node.key)) return;
    seen.add(node.key);
    out.push({ node, level, parent });
    for (const child of node.children) walk(child, level + 1, node);
  };
  for (const root of roots) walk(root, 0, null);
  return out;
}

export const MESSAGE_ORDER = { queued: 0, undeliverable: 1, delivered: 2, read: 3 };

/*
 * The feed: one item per activity entry, except that the changes of one message to one recipient
 * are one item whose mark moves, and a `delegated` or `spawned` item learns when it started.
 */
export function buildFeed(entries) {
  const items = [];
  const messages = new Map();
  const asked = new Map(); // task -> delegated/spawned item
  const titles = new Map(); // task -> title, for entries about a task that has since left the board
  for (const e of entries) {
    if (e.type === 'message') {
      const key = e.id + ' ' + e.recipient;
      const item = messages.get(key);
      if (item) {
        item.entry = e;
        item.times[e.state] = e.at;
        continue;
      }
      const made = { key: 'msg:' + key, entry: e, at: e.at, seq: e.seq, times: { [e.state]: e.at } };
      messages.set(key, made);
      items.push(made);
      continue;
    }
    const item = { key: 'e:' + e.seq, entry: e, at: e.at, seq: e.seq };
    if (e.task && e.title) titles.set(e.task, e.title);
    else if (titles.has(e.task)) item.title = titles.get(e.task);
    if (e.type === 'delegated' || e.type === 'spawned') asked.set(e.task, item);
    if ((e.type === 'started' || e.type === 'start-failed') && asked.has(e.task)) {
      const origin = asked.get(e.task);
      if (e.type === 'started') origin.started = { at: e.at, ws: e.ws };
      else origin.failed = { at: e.at };
    }
    items.push(item);
  }
  return items;
}

/** Appends entries in order without repeats; `gap` says some were missed and must be fetched. */
export function mergeEntries(have, incoming) {
  let last = have.length ? have[have.length - 1].seq : 0;
  let gap = false;
  for (const e of [...incoming].sort((a, b) => a.seq - b.seq)) {
    if (e.seq <= last) continue;
    if (have.length && e.seq > last + 1) { gap = true; break; }
    have.push(e);
    last = e.seq;
  }
  return { entries: have, last, gap };
}

export const FEED_GROUPS = {
  delegation: ['assigned', 'delegated', 'spawned', 'started', 'start-failed', 'cancelled', 'lost', 'lead-gone', 'released', 'woken', 'archived'],
  messages: ['message'],
  reports: ['reported', 'check'],
  approvals: ['approval', 'refused'],
  mission: ['status', 'stopped', 'resumed', 'task'],
  agents: ['member-state', 'tool'],
};

/** Workspaces (and member ids) an entry is about, for the member filter. */
export function actorsOf(e) {
  const refs = [e.member, e.from, e.to, e.child, e.by];
  if (e.type === 'assigned') refs.push(e.to);
  const out = new Set();
  for (const r of refs) {
    if (!r || typeof r !== 'object') continue;
    if (r.ws) out.add(r.ws);
    if (r.member) out.add('m:' + r.member);
  }
  return out;
}

export function filterFeed(items, { member = '', group = '' } = {}) {
  return items.filter(({ entry }) => {
    if (group && !FEED_GROUPS[group].includes(entry.type)) return false;
    // State and tool changes are only listed when asked for.
    if (!group && FEED_GROUPS.agents.includes(entry.type)) return false;
    if (!member) return true;
    const actors = actorsOf(entry);
    return member.split(' ').some((id) => actors.has(id));
  });
}

/** Problems a crew draft has before the server is asked: [{ code, field, params }]. */
export function draftProblems(draft) {
  const out = [];
  if (!draft.name.trim()) out.push({ code: 'field.required', field: 'name', params: { field: 'name' } });
  if (!draft.members.length) out.push({ code: 'crew.members', field: 'members', params: { max: 12 } });
  else if (draft.members.filter((m) => m.lead).length !== 1) out.push({ code: 'crew.lead', field: 'members', params: {} });
  if (Array.isArray(draft.projects) && !draft.projects.length) out.push({ code: 'crew.projects', field: 'projects', params: {} });
  const seen = new Set();
  draft.members.forEach((m, i) => {
    const name = m.name.trim().toLowerCase();
    if (!m.role.trim()) out.push({ code: 'crew.required', field: `members.${i}.role`, params: {} });
    if (['human', 'all', 'crew'].includes(name)) out.push({ code: 'crew.nameReserved', field: `members.${i}.name`, params: { name } });
    else if (name && seen.has(name)) out.push({ code: 'crew.nameTaken', field: `members.${i}.name`, params: { name: m.name.trim() } });
    seen.add(name);
  });
  return out;
}

// What the editor saves of a crew; the rest (id, dates) is the server's.
const CREW_FIELDS = ['name', 'description', 'projects', 'members', 'limits', 'release', 'approveSpawns', 'autoAllowCrewCommands', 'paused'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The fields of a draft that differ from the crew it was made from: only those are saved. */
export const draftChanges = (draft, base) => Object.fromEntries(CREW_FIELDS.filter((k) => !same(draft[k], base[k])).map((k) => [k, draft[k]]));

/** A draft left open, on the crew as it is now: what the user changed stays, the rest follows. */
export const rebaseDraft = (draft, base, crew) => ({ ...structuredClone(crew), ...draftChanges(draft, base) });

/** Whether a crew can be given a mission in a project. */
export const takes = (crew, projectId) => crew.projects === 'all' || crew.projects.includes(projectId);

/** There is always exactly one lead: choosing one unsets the others, removing it moves it up. */
export function withLead(members, index) {
  const at = index ?? members.findIndex((m) => m.lead);
  return members.map((m, i) => ({ ...m, lead: i === Math.max(0, at) }));
}

/** Roles of a domain (all when empty) whose name or summary matches every word, accents ignored. */
export function searchRoles(catalogue, { domain = '', query = '', lang = 'en' } = {}) {
  const plain = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const words = plain(query).split(/\s+/).filter(Boolean);
  return catalogue.filter((r) => {
    if (domain && r.domain !== domain) return false;
    const text = plain([r.id, r.name?.[lang], r.name?.en, r.summary?.[lang]].join(' '));
    return words.every((w) => text.includes(w));
  });
}

/** Only catalogue-style avatar ids name a portrait file. */
export const portraitPath = (avatar) => (/^[a-z0-9][a-z0-9-]{0,39}$/.test(avatar || '') ? `assets/crew/${avatar}.webp` : null);
