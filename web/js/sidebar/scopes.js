// The missions and the companies of the sidebar, as rows. Pure: no DOM, no store, no texts.
// What belongs where is the rule in docs/design/scopes.md.
import { fold } from '../core/format.js';
import { aggregate, needsYou } from '../core/status.js';
import { proposed, isLive, pulse } from '../orch/company/model.js';
import { isOpenMission } from '../orch/crews/model.js';
import { inView, stateOfWorkspace } from './model.js';

const DAY = 24 * 60 * 60 * 1000;
const ORDER = { chief: 0, lead: 0, member: 1, helper: 2 };
const newest = (a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(a.id).localeCompare(String(b.id));

/*
 * input: { workspaces: those of agents only, missions, companies (what the server lists now),
 *          known: whether those lists are here (else what is missing from them is not over),
 *          sessionsOf, stoppedOf, roleText(member, origin), filter, view: { missions, companies },
 *          selected, folds: Map(key -> open), now, suffix: '@machine' for another machine's }
 * returns { missions, companies }, each { rows, count, asks, first, hits, past }:
 *   asks    how many things in it need the user; first: where the first of them is
 *   past    its workspaces that nobody needs any more (what "archive ..." archives)
 */
export function buildScopes({ workspaces, missions = [], companies = [], known = true, sessionsOf, stoppedOf = () => [], roleText = () => '', filter = '', view = {}, selected, folds = new Map(), now = Date.now(), suffix = '' }) {
  const query = fold(filter.trim());
  const matches = (...texts) => texts.some((x) => x && fold(x).includes(query));
  const isOpen = (key, byDefault) => query !== '' || (folds.has(key) ? folds.get(key) : byDefault);

  // ---- every mission, with its agents ----
  const all = new Map();
  for (const m of missions) all.set(m.id, { id: m.id, live: m, title: m.title, status: m.status, crew: m.crewName, project: m.project, company: m.company || null, createdAt: m.createdAt, agents: [], who: new Map((m.members || []).filter((x) => x.ws).map((x) => [x.ws, x])) });
  for (const ws of workspaces) {
    const o = ws.origin;
    const id = o.mission || 'w' + ws.id;
    if (!all.has(id)) all.set(id, { id, live: null, title: o.title || '', status: null, crew: o.crewName, project: ws.projectId, company: o.company, createdAt: ws.created, agents: [], who: new Map() });
    const m = all.get(id);
    m.agents.push(ws);
    m.createdAt ||= ws.created;
    if (o.company) { m.company = { ...o.company, ...m.company, n: o.company.n, name: o.company.name }; m.chief ||= o.role === 'chief'; }
  }
  for (const m of all.values()) {
    m.chief ||= !!m.live?.company?.chief;
    m.active = m.agents.filter((w) => w.status !== 'archived');
    m.archived = m.agents.filter((w) => w.status === 'archived');
    m.open = !!m.live && isOpenMission(m.live);
    const sessions = m.active.flatMap((w) => sessionsOf(w.id));
    m.asking = m.active.filter((w) => sessionsOf(w.id).some(needsYou));
    m.own = m.live ? (m.live.requests?.length || 0) + (m.status === 'review' ? 1 : 0) + (m.open && m.live.leadGone ? 1 : 0) : 0;
    m.asks = m.asking.length + m.own;
    m.working = m.open || sessions.some((s) => s.state === 'busy');
    m.state = m.asks ? 'perms' : aggregate(m.active.map((w) => stateOfWorkspace(w, sessionsOf(w.id), stoppedOf(w.id)))) || 'idle';
    m.past = !m.asks && !m.working && known && (!m.live || !m.active.length || now - (m.live.updatedAt || 0) > DAY);
    m.over = !m.open && (known || !!m.live);
    m.shown = m.agents.length > 0 || m.open || m.asks > 0;
  }

  const agentRow = (m, ws, level, extra = {}) => {
    const sessions = sessionsOf(ws.id);
    const member = m.who.get(ws.id);
    const o = ws.origin;
    return {
      type: 'workspace', key: 'w:' + ws.id, ws, level, sessions, stopped: stoppedOf(ws.id), state: stateOfWorkspace(ws, sessions, stoppedOf(ws.id)), selected: selected === ws.id,
      agent: { name: member?.name || o.name || ws.name, role: roleText(member, o) }, rest: ws.status === 'ready' && !sessions.length && (!!member?.released || !m.open), ...extra,
    };
  };

  /** The rows of the agents of a mission: who started whom, the first one first. */
  function agentRows(m, level, whole, mode, count) {
    const text = (ws) => matches(ws.name, ws.branch, m.who.get(ws.id)?.name, ws.origin.name, roleText(m.who.get(ws.id), ws.origin));
    const ids = new Set(m.active.map((w) => w.id));
    const parentOf = (ws) => { const p = m.who.get(ws.id)?.parent || ws.parentId; return p !== ws.id && ids.has(p) ? p : null; };
    const sorted = [...m.active].sort((a, b) => ORDER[a.origin.role] - ORDER[b.origin.role] || (a.created || 0) - (b.created || 0) || a.id.localeCompare(b.id));
    const rows = [];
    const seen = new Set();
    const visit = (ws, depth) => {
      if (seen.has(ws.id)) return false;
      seen.add(ws.id);
      const at = rows.length;
      const kids = sorted.filter((w) => parentOf(w) === ws.id).map((w) => visit(w, depth + 1)).some(Boolean);
      const own = query ? text(ws) : ws.id === selected || inView(mode, sessionsOf(ws.id), stateOfWorkspace(ws, sessionsOf(ws.id)));
      if (own && query) count.hits += 1;
      if (!own && !kids && !(query && whole)) return false;
      rows.splice(at, 0, agentRow(m, ws, level + depth));
      return true;
    };
    for (const ws of sorted) if (!parentOf(ws)) visit(ws, 0);
    for (const ws of sorted) visit(ws, 0); // who started each other would be hidden
    return rows.concat(archivedRows(m, m.archived, m.id, level, whole, text, mode, count));
  }
  function archivedRows(m, list, id, level, whole, text, mode, count) {
    if (mode !== 'all') return [];
    const found = list.filter((w) => !query || text(w));
    if (query) count.hits += found.length;
    const shown = query && whole ? list : found;
    if (!shown.length) return [];
    const key = 'a:' + id + suffix;
    const expanded = isOpen(key, shown.some((w) => w.id === selected));
    const head = { type: 'archived', key, level, expanded, count: shown.length };
    return expanded ? [head, ...shown.map((w) => agentRow(m, w, level + 1))] : [head];
  }

  function missionRows(m, level, mode, count) {
    const own = query && matches(m.title, m.crew);
    if (own) count.hits += 1;
    const inside = agentRows(m, level + 1, own || (query && m.named), mode, count);
    if (query && !own && !m.named && !inside.length) return [];
    if (!query && mode === 'work' && !m.working && !m.asks && !inside.length) return [];
    if (!query && mode === 'needs' && !m.asks && !inside.length) return [];
    const key = 'x:' + m.id + suffix;
    const expanded = inside.length ? isOpen(key, m.open || m.asks > 0 || (!m.over && m.working)) : undefined;
    const head = {
      type: 'mission', key, id: m.id, level, expanded, title: m.title, status: m.status, crew: m.crew, project: m.project, asks: m.asks, count: m.active.length, state: m.state,
      working: m.working, over: m.over, gone: known && !m.live, live: !!m.live, unread: m.active.some((w) => w.unread), selected: !expanded && m.agents.some((w) => w.id === selected),
      tidy: m.over && !m.asks && !m.working ? m.active.map((w) => w.id) : [],
    };
    return expanded ? [head, ...inside] : [head];
  }
  const firstOf = (list) => {
    for (const m of list) {
      if (m.asking.length) return { type: 'workspace', id: m.asking[0].id };
      if (m.own) return { type: m.chief ? 'company' : 'mission', id: m.chief ? m.company.id : m.id };
    }
    return null;
  };
  const tidy = (list) => list.filter((m) => m.over && !m.asks && !m.working).flatMap((m) => m.active.map((w) => w.id));

  // ---- missions: under way, then what has just ended, then what is over for a day ----
  const crews = [...all.values()].filter((m) => !m.company && m.shown).sort((a, b) => Number(a.over && !a.asks) - Number(b.over && !b.asks) || newest(a, b));
  const found = { hits: 0 };
  const mode = query ? 'all' : view.missions || 'all';
  const rows = crews.filter((m) => !m.past).flatMap((m) => missionRows(m, 1, mode, found));
  const before = mode === 'all' ? crews.filter((m) => m.past) : [];
  const beforeRows = before.flatMap((m) => missionRows(m, 2, mode, found));
  if (beforeRows.length) {
    const key = 'h:missions' + suffix;
    const expanded = isOpen(key, before.some((m) => m.agents.some((w) => w.id === selected)));
    rows.push({ type: 'history', key, what: 'finished', level: 1, expanded, count: before.length });
    if (expanded) rows.push(...beforeRows);
  }

  // ---- companies ----
  const firms = new Map(companies.map((c) => [c.id, { id: c.id, live: c, name: c.name, createdAt: c.createdAt, cycles: new Map() }]));
  for (const m of all.values()) {
    if (!m.company || !m.shown) continue;
    if (!firms.has(m.company.id)) firms.set(m.company.id, { id: m.company.id, live: null, name: m.company.name || null, createdAt: Infinity, cycles: new Map() });
    const cycles = firms.get(m.company.id).cycles;
    const id = m.company.cycle || '';
    if (!cycles.has(id)) cycles.set(id, { id, n: null, missions: [] });
    cycles.get(id).n ||= m.company.n || null;
    cycles.get(id).missions.push(m);
  }
  const companyRows = [];
  const got = { hits: 0 };
  const how = query ? 'all' : view.companies || 'all';
  let asks = 0, first = null;
  const earlierWs = [];
  for (const c of [...firms.values()].sort((a, b) => a.createdAt - b.createdAt || String(a.name).localeCompare(String(b.name)))) {
    const now_ = c.live?.cycle || null;
    if (now_ && !c.cycles.has(now_.id)) c.cycles.set(now_.id, { id: now_.id, n: now_.n, missions: [] });
    const cycles = [...c.cycles.values()];
    for (const y of cycles) {
      y.current = !!now_ && y.id === now_.id;
      if (y.current) y.n = now_.n;
      y.missions.sort((a, b) => Number(!!b.chief) - Number(!!a.chief) || newest(b, a));
      y.own = y.current && proposed(c.live).length ? 1 : 0;
      y.asks = y.own + y.missions.reduce((n, m) => n + m.asks, 0);
      y.working = (y.current && isLive(now_)) || y.missions.some((m) => m.working);
      y.earlier = !y.current && !y.working && !y.asks && known;
      y.at = Math.max(0, ...y.missions.map((m) => m.createdAt || 0));
      if (y.earlier) earlierWs.push(...tidy(y.missions));
    }
    cycles.sort((a, b) => Number(!!b.current) - Number(!!a.current) || (b.n || 0) - (a.n || 0) || b.at - a.at);
    const claims = c.live ? c.live.objectives.filter((o) => o.claimed && o.status === 'open').length : 0;
    c.asks = claims + cycles.reduce((n, y) => n + y.asks, 0);
    c.working = cycles.some((y) => y.working);
    asks += c.asks;
    if (!first && c.asks) first = cycles.some((y) => y.own) || claims ? { type: 'company', id: c.id } : firstOf(cycles.flatMap((y) => y.missions));

    const named = query !== '' && matches(c.name);
    if (named) got.hits += 1;
    const cycleRows = (y, level) => {
      const inside = y.missions.flatMap((m) => {
        m.named = named;
        return m.chief ? agentRows(m, level + 1, named, how, got) : missionRows(m, level + 1, how, got);
      });
      if (!inside.length && (query ? !named : how !== 'all' || !y.current)) return [];
      const key = 'y:' + (y.id || c.id) + suffix;
      const expanded = inside.length ? isOpen(key, !y.earlier && (y.working || y.asks > 0)) : undefined;
      const holds = y.missions.some((m) => m.agents.some((w) => w.id === selected));
      const head = {
        type: 'cycle', key, id: y.id, company: c.id, level, expanded, n: y.n, status: y.current ? now_.status : null, asks: y.asks, working: y.working, state: y.asks ? 'perms' : aggregate(y.missions.map((m) => m.state)) || 'idle',
        count: y.missions.reduce((n, m) => n + m.active.length, 0), unread: y.missions.some((m) => m.active.some((w) => w.unread)), selected: !expanded && holds,
      };
      return expanded ? [head, ...inside] : [head];
    };
    const inside = cycles.filter((y) => !y.earlier).flatMap((y) => cycleRows(y, 2));
    const old = how === 'all' ? cycles.filter((y) => y.earlier) : [];
    const oldRows = old.flatMap((y) => cycleRows(y, 3));
    const holds = (list) => list.some((y) => y.missions.some((m) => m.agents.some((w) => w.id === selected)));
    if (oldRows.length) {
      const key = 'h:' + c.id + suffix;
      const expanded = isOpen(key, holds(old));
      inside.push({ type: 'history', key, what: 'earlier', level: 2, expanded, count: old.length });
      if (expanded) inside.push(...oldRows);
    }
    if (query ? !named && !inside.length : how === 'needs' ? !c.asks && !inside.length : how === 'work' ? !c.working && !c.asks && !inside.length : false) continue;
    const key = 'c:' + c.id + suffix;
    const expanded = inside.length ? isOpen(key, c.working || c.asks > 0 || holds(cycles)) : undefined;
    companyRows.push({
      type: 'company', key, id: c.id, level: 1, expanded, name: c.name, pulse: c.live ? pulse(c.live) : null, n: now_?.n || null, live: !!c.live, gone: known && !c.live && !!c.name,
      asks: c.asks, working: c.working, state: c.asks ? 'perms' : aggregate(cycles.flatMap((y) => y.missions.map((m) => m.state))) || 'idle',
      count: cycles.reduce((n, y) => n + y.missions.reduce((k, m) => k + m.active.length, 0), 0),
      unread: cycles.some((y) => y.missions.some((m) => m.active.some((w) => w.unread))), selected: !expanded && holds(cycles),
    });
    if (expanded) companyRows.push(...inside);
  }

  return {
    missions: { rows, count: crews.filter((m) => !m.past).length, asks: crews.reduce((n, m) => n + m.asks, 0), first: firstOf(crews), hits: found.hits, past: tidy(crews), any: crews.length > 0 },
    companies: { rows: companyRows, count: firms.size, asks, first, hits: got.hits, past: earlierWs, any: firms.size > 0 },
  };
}
