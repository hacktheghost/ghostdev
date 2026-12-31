'use strict';
/*
 * Who may do what, once somebody has signed in (auth.js says who it is). One table names every
 * browser route with the least role it needs; the router asks authorize() before each handler.
 * A route that is not in the table is the Owner's: a route added later is closed to everybody
 * else until somebody writes it down here, and server/test/access.test.js fails meanwhile.
 *
 * Below the Owner a request must also say what it is about, and that must belong to a project
 * shared with the person. What a rule names is read from the same query and the same parsed
 * body that the handler gets. Lists are cut to what is shared, live events too.
 *
 * What this is not: a terminal is a shell of the server's user, so an Editor can go around all
 * of it. Threat model: docs/sharing.md.
 */
const { HttpError, bufferBody, readJson } = require('./http');
const { SESSION_RE } = require('./launches');
const { inside, realpathSoft } = require('./paths');

const RANK = { viewer: 1, editor: 2, owner: 3 };
const MAX_BODY = 8 * 1024 * 1024; // the largest a route below the Owner takes as JSON

const refuse = (status, message, code, params = {}) => new HttpError(status, message, { code, params });
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/*
 * What a rule says besides the role:
 *   q, b    { key: kind } of the query or the JSON body: ws, session, project, or a kind that a
 *           module knows about (KINDS). Every one that is there has to be shared; "?" after the kind: it may be missing, but one of the
 *           rule's keys has to be there
 *   files   the handler gets the shared folders only (req.person, lib/routes.js)
 *   open    about nobody's work
 *   check   (body, one) more to look at; `one(kind, value)` throws unless it is shared
 *   only    (answer, view) what of the answer is shown
 */
const ws = { q: { ws: 'ws' } }, inBody = { b: { ws: 'ws' } }, byId = { b: { id: 'ws' } }, task = { b: { id: 'task' } };
const either = { q: { ws: 'ws?', project: 'project?' } }, eitherBody = { b: { ws: 'ws?', project: 'project?' } };
const files = { files: true };
const mission = { q: { id: 'mission' } };
const list = (keep, shape) => ({ only: (answer, view) => answer.filter((item) => keep(item, view)).map((item) => (shape ? shape(item, view) : item)) });

// Which company a workspace was made for is said to whom the company is shared with; to the others, only that it was one.
const workspaceShown = (w, view) => (w.origin && w.origin.company && !view.company(w.origin.company.id)
  ? Object.assign({}, w, { origin: Object.assign({}, w.origin, { title: w.origin.role === 'chief' ? null : w.origin.title, company: Object.assign({}, w.origin.company, { name: null }) }) }) : w);
const projectShown = ({ id, name, path, defaultBase, setup, created }, view) => (view.role === 'editor' ? { id, name, path, defaultBase, setup, created } : { id, name, path, defaultBase, setup: null, created });
// How an agent is started can hold what the Owner typed there; a Viewer starts none.
const agentShown = (agent, view) => (view.role === 'editor' ? agent : { id: agent.id, name: agent.name, builtin: agent.builtin, provider: agent.provider, capabilities: agent.capabilities, available: agent.available });
// Who the crew is, not how its agents are started nor what they are told.
const crewShown = ({ id, name, description, projects, members, limits, approveSpawns, paused, createdAt, updatedAt }, view) => ({
  id, name, description, projects: projects === 'all' ? 'all' : projects.filter(view.project), limits, approveSpawns, paused, createdAt, updatedAt,
  members: members.map((m) => ({ id: m.id, name: m.name, role: m.role, avatar: m.avatar, lead: m.lead, canSpawn: m.canSpawn }))
});
// A company, for somebody all of its projects are shared with: what it is after and what it did.
// How much of each AI service is used is about the Owner's accounts, and what the Owner told the chief is theirs.
const brakeShown = (b) => (/^usage\./.test(b.code) ? { code: 'usage', params: {}, message: 'the usage limits of the owner', at: b.at, until: b.until } : b);
const brakesShown = (l) => (l || []).map(brakeShown);
const reportShown = (r) => r && Object.assign({}, r, { spend: Object.assign({}, r.spend, { usage: [], before: [], costUsd: null }), waiting: r.waiting.map((i) => Object.assign({}, i, { brakes: brakesShown(i.brakes) })) });
const cycleShown = (c) => c && Object.assign({}, c, {
  brakes: brakesShown(c.brakes), heldBy: brakesShown(c.heldBy), saw: c.saw && Object.assign({}, c.saw, { usage: [] }), report: reportShown(c.report),
  items: c.items.map((i) => Object.assign({}, i, { hold: brakesShown(i.hold) }))
});
const companyShown = (c) => Object.assign({}, c, {
  notes: [], ceilings: null, budget: Object.assign({}, c.budget, { meters: [] }), cycle: cycleShown(c.cycle),
  reports: { last: reportShown(c.reports.last), digest: reportShown(c.reports.digest) }
});
const cyclesShown = (answer) => ({ cycles: answer.cycles.map(cycleShown), digests: answer.digests.map(reportShown) });
// Share links open an artifact to anybody who has them: they are the Owner's to give.
const artifactsShown = (answer, view) => Object.assign({}, answer, {
  artifacts: answer.artifacts.filter((a) => view.ws(a.workspaceId)).map((a) => Object.assign({}, a, { links: [] })),
  links: { enabled: false, locked: answer.links.locked, origin: null }
});
// A Viewer browses what can only be read (modules/database.js refuses the rest), and is not told where it is.
const databasesShown = (answer, view) => (view.role === 'editor' ? answer
  : Object.assign({}, answer, { connections: answer.connections.filter((c) => !c.writes).map(({ id, name, engine, writes }) => ({ id, name, engine, writes })) }));
const dropsShown = (answer, view) => Object.assign({}, answer, { requests: answer.requests.filter((r) => view.ws(r.workspaceId)), offers: answer.offers.filter((o) => view.ws(o.workspaceId)) });
const statsShown = ({ label, version, files: on, filesRw, touchScroll, ts }, view) => ({ label, version, files: on, filesRw: filesRw && view.role === 'editor', fetchUrl: false, touchScroll, ts });

// For a support request: what somebody the server is shared with sees anyway. The machine, its
// programs and how people sign in are the Owner's to tell.
const diagnosticsShown = ({ product, version, commit, desktop }) => ({ product, version, commit, desktop });

const VIEWER = {
  'GET /about': { open: true }, 'GET /about/news': { open: true }, 'GET /about/notices': { open: true }, 'GET /about/notices/text': { open: true }, // the same on every server
  'GET /about/diagnostics': { open: true, only: diagnosticsShown },
  'GET /events': { open: true }, // cut event by event: eventFor()
  'GET /stats': { open: true, only: statsShown },
  'GET /agents': { open: true, ...list(() => true, agentShown) },
  'GET /sessions': { open: true, ...list((s, view) => view.ws(s.workspaceId)) },
  'GET /workspaces': { open: true, ...list((w, view) => view.project(w.projectId), workspaceShown) },
  'GET /projects': { open: true, ...list((p, view) => view.project(p.id), projectShown) },
  'GET /notices': { open: true, ...list((n, view) => view.ws(n.workspaceId)) },
  'GET /timeline/overview': { open: true, ...list((row, view) => view.project(row.projectId)) },
  'GET /sessions/peek': { q: { s: 'session' } },
  'POST /shared/ticket': { b: { s: 'session' } }, // lib/shared-tty.js: read-only for a Viewer
  'GET /fs/list': files, 'GET /fs/read': files,
  'GET /git/status': ws, 'GET /git/diff': ws, 'GET /git/file': ws, 'GET /git/log': ws, 'GET /git/commit': ws, 'GET /git/branches': ws, 'GET /git/conflict': ws,
  'GET /checkpoints': ws, 'GET /checkpoints/diff': ws,
  'GET /checks': { q: { project: 'project' } }, 'GET /checks/status': ws, 'GET /checks/run': ws, 'GET /checks/runs': ws,
  'GET /timeline': { q: { ws: 'ws?', s: 'session?' } }, 'GET /timeline/summary': ws,
  'GET /chat/sessions': ws, 'GET /chat/steps': { q: { s: 'session' } }, 'GET /chat/step': { q: { s: 'session' } },
  'GET /tasks': { q: { project: 'project' } }, 'GET /tasks/get': { q: { id: 'task' } }, 'GET /messages': { q: { project: 'project' } },
  // Opening one makes an address for this browser and changes nothing.
  'GET /artifacts': { open: true, only: artifactsShown }, 'GET /artifacts/download': { q: { id: 'artifact' } }, 'POST /artifacts/open': { b: { id: 'artifact' } },
  'GET /db': { ...ws, only: databasesShown }, 'POST /db/tables': inBody, 'POST /db/table': inBody, 'POST /db/rows': inBody, // these read
  'GET /crews': { open: true, ...list((c, view) => view.crew(c.id), crewShown) }, 'GET /crews/get': { q: { id: 'crew' }, only: crewShown },
  'GET /capabilities': { open: true },
  'GET /crews/roles': { open: true }, 'GET /crews/templates': { open: true }, // the same on every server
  'GET /crews/missions': { open: true, ...list((m, view) => view.project(m.project)) }, 'GET /crews/missions/get': mission, 'GET /crews/missions/activity': mission,
  'GET /companies': { open: true, ...list((c, view) => view.company(c.id), companyShown) },
  'GET /companies/get': { q: { id: 'company' }, only: companyShown }, 'GET /companies/cycles': { q: { id: 'company' }, only: cyclesShown }
};

const EDITOR = {
  'GET /shells': { open: true },
  'GET /agents/models': { open: true },
  'GET /projects/refs': { q: { id: 'project' } },
  'POST /sessions/kill': { b: { s: 'session' } }, 'POST /sessions/send': { b: { s: 'session' } }, 'POST /sessions/redraw': { b: { s: 'session' } },
  // A plain folder is no project's.
  'POST /workspaces/create': { b: { projectId: 'project', parentId: 'ws?' }, check(body) { if (body.kind === 'dir') throw refuse(403, 'only the owner opens plain folders', 'auth.role', { needs: 'owner' }); } },
  // Who may end or start a session of a workspace may do it for the agent of a mission there too;
  // releasing a whole mission is the Owner's, like stopping it.
  'POST /crews/members/release': { b: { id: 'mission', ws: 'ws' } }, 'POST /crews/members/wake': { b: { id: 'mission', ws: 'ws' } },
  'GET /sessions/unused': { open: true, only: (answer, view) => ({ ...answer, sessions: answer.sessions.filter((s) => view.ws(s.workspaceId)) }) },
  'POST /sessions/unused/close': { open: true, b: {}, check(body, one) { for (const s of Array.isArray(body.sessions) ? body.sessions : [null]) one('session', s); } },
  'POST /workspaces/update': { b: { id: 'ws', parentId: 'ws?' } },
  'POST /workspaces/terminal': byId, 'POST /workspaces/retry': byId, 'POST /workspaces/archive': byId, 'POST /workspaces/restore': byId, 'POST /workspaces/delete': byId,
  'PUT /fs/upload': files, 'POST /fs/save': files, 'POST /fs/create': files, 'POST /fs/mkdir': files, 'POST /fs/rename': files, 'POST /fs/move': files, 'POST /fs/delete': files,
  'POST /git/stage': inBody, 'POST /git/unstage': inBody, 'POST /git/discard': inBody, 'POST /git/stage-hunk': inBody, 'POST /git/unstage-hunk': inBody, 'POST /git/discard-hunk': inBody,
  'POST /git/commit': inBody, 'POST /git/checkout': inBody, 'POST /git/merge-base-update': inBody, 'POST /git/abort': inBody, 'POST /git/continue': inBody,
  'POST /git/pull': inBody, 'POST /git/push': inBody, 'POST /git/fetch': inBody, 'POST /git/search': inBody, 'POST /git/replace': inBody, 'POST /git/resolve': inBody,
  'POST /git/ai/commit-message': inBody, 'GET /git/pr': ws, 'POST /git/pr/create': inBody,
  'GET /git/forge': either, 'GET /git/pr/status': either, 'GET /git/prs': either, 'GET /git/pr/prompt/checks': either, 'GET /git/pr/prompt/comments': either,
  'GET /git/pr/workspace': either, 'GET /git/issues': either, 'GET /git/issue': either, 'GET /git/issue/workspace': either,
  'POST /git/pr/workspace': { b: { ws: 'ws?', project: 'project?', parentId: 'ws?' } }, 'POST /git/issue/workspace': { b: { ws: 'ws?', project: 'project?', parentId: 'ws?' } },
  'POST /git/pr/merge': eitherBody, 'POST /git/pr/auto-merge/disable': eitherBody,
  'POST /checkpoints/create': inBody, 'POST /checkpoints/restore': inBody,
  'POST /checks/run': inBody, 'POST /checks/cancel': inBody,
  'POST /tasks/create': { b: { project: 'project' } }, 'POST /tasks/claim': { b: { id: 'task', ws: 'ws' } },
  'POST /tasks/update': task, 'POST /tasks/release': task, 'POST /tasks/complete': task, 'POST /tasks/approve': task, 'POST /tasks/delete': task,
  'POST /messages/send': { b: { project: 'project?', to: 'any' }, check(body, one) { if (body.to === 'all') one('project', body.project); else one('ws', body.to); } },
  // One's own comments only: modules/artifacts.js.
  'POST /artifacts/comment': { b: { id: 'artifact' } }, 'POST /artifacts/comment/remove': { b: { id: 'artifact' } },
  'POST /db/query': inBody, 'POST /db/export': inBody,
  'GET /drops': { open: true, only: dropsShown },
  // Into a folder of the file explorer, or for a workspace.
  'POST /drops/begin': { b: { ws: 'ws?', s: 'session?', request: 'request?' }, files: true, check(body) {
    if (typeof body.dir !== 'string' && !body.ws && !body.s && !body.request) throw refuse(403, 'say which workspace this is about', 'auth.notShared');
  } },
  'PUT /drops/chunk': { q: { id: 'upload' } }, 'GET /drops/state': { q: { id: 'upload' } }, 'POST /drops/finish': { b: { id: 'upload' } }, 'POST /drops/cancel': { b: { id: 'upload' } },
  'POST /drops/insert': { b: { s: 'session', id: 'drop?' }, files: true }, 'POST /drops/remove': { b: { id: 'drop' } },
  'POST /drops/decline': { b: { request: 'request' } }, 'GET /drops/offer': { q: { id: 'offer' } }, 'POST /drops/offer/dismiss': { b: { id: 'offer' } },
  'GET /preview/ports': ws, 'POST /preview/ticket': inBody, 'POST /preview/options': inBody,
  'POST /pastes/upload': { q: { ws: 'ws?', s: 'session?' } }, 'POST /pastes/insert': { b: { s: 'session' } }
};

// Written out, so that leaving a new route out is a decision and not an oversight.
const OWNER = `
GET /usage
GET /sessions/restore POST /sessions/restore POST /sessions/restore/dismiss POST /sessions/rename POST /sessions/watching
POST /fs/reveal POST /fs/fetch-url
GET /agents/versions GET /agents/preflight GET /agents/setup-state
POST /agents/start-here POST /agents/save POST /agents/delete POST /agents/setup POST /agents/setup-dismiss POST /agents/runtime
GET /projects/discover GET /projects/folders POST /projects/add POST /projects/init POST /projects/update POST /projects/remove
GET /accounts GET /accounts/flow POST /accounts/signin POST /accounts/signout POST /accounts/add POST /accounts/use POST /accounts/remove POST /accounts/key POST /accounts/key/delete
GET /providers GET /providers/spend GET /providers/export POST /providers/save POST /providers/key POST /providers/test POST /providers/balance POST /providers/remove
GET /people POST /people/invite POST /people/add POST /people/reset POST /people/update POST /people/signout POST /people/remove GET /people/audit
GET /assistant POST /assistant/open POST /assistant/restart POST /assistant/stop POST /assistant/settings POST /assistant/confirm
GET /automations GET /automations/runs POST /automations/save POST /automations/delete POST /automations/enable POST /automations/disable POST /automations/run
POST /automations/preview-schedule POST /automations/webhook/secret
GET /browser/status GET /browser/stream GET /browser/settings POST /browser/drawn POST /browser/control POST /browser/input POST /browser/do POST /browser/stop POST /browser/settings
GET /checkpoints/settings POST /checkpoints/settings POST /checks/save POST /checks/delete POST /checks/settings
POST /drops/reveal
GET /handoff/options GET /handoff/draft GET /handoff/list GET /handoff/get POST /handoff/start POST /handoff/feed POST /handoff/unfeed POST /handoff/remove POST /handoff/model
GET /harness GET /harness/starters GET /harness/file GET /harness/trash GET /harness/audit
POST /harness/file/save POST /harness/item/create POST /harness/item/delete POST /harness/item/restore POST /harness/settings/patch
GET /machines POST /machines/add POST /machines/update POST /machines/remove POST /machines/retry POST /machines/allow POST /machines/allow/cancel POST /machines/revoke
GET /machines/ssh/job POST /machines/ssh/add POST /machines/ssh/accept POST /machines/ssh/cancel
GET /machines/call POST /machines/call PUT /machines/call DELETE /machines/call PATCH /machines/call POST /machines/ticket
GET /fanout GET /fanout/get POST /fanout/create POST /fanout/pick POST /fanout/remove
POST /messages/read POST /pastes/remove
GET /crews/roster POST /crews/create POST /crews/update POST /crews/delete POST /crews/assign
POST /crews/missions/stop POST /crews/missions/resume POST /crews/missions/remove POST /crews/missions/release
GET /crews/release/first POST /crews/release/keep POST /crews/release/dismiss
GET /companies/templates GET /companies/report POST /companies/preview
POST /companies/create POST /companies/setup POST /companies/update POST /companies/delete
POST /companies/pause POST /companies/resume POST /companies/kill POST /companies/cycle POST /companies/plan/decide POST /companies/message
POST /companies/objectives/save POST /companies/objectives/remove
GET /crews/proposals POST /crews/proposals/accept POST /crews/proposals/decline
GET /crews/import POST /crews/import/read GET /crews/source POST /crews/export
GET /crews/requests POST /crews/requests/approve POST /crews/requests/deny POST /crews/delegations/start
GET /machine GET /machine/summary GET /machine/incidents POST /machine/freeze POST /machine/thaw POST /machine/close POST /machine/settings
GET /machine/heavy POST /machine/heavy POST /machine/heavy/done
GET /push/key POST /push/subscribe POST /push/unsubscribe POST /push/test
GET /relay POST /relay/pair POST /relay/pair/cancel POST /relay/revoke POST /relay/rotate
GET /roots GET /roots/browse POST /roots/check POST /roots/add POST /roots/remove
POST /artifacts/remove POST /artifacts/links POST /artifacts/share POST /artifacts/unshare
GET /sessions/restore/settings POST /sessions/restore/settings
GET /desktop/update POST /desktop/update POST /desktop/update/check POST /desktop/update/download
GET /setup POST /setup POST /setup/folder
GET /software GET /software/plan POST /software/install POST /software/cancel POST /software/dismiss POST /software/rollback POST /software/remove POST /software/settings POST /software/check
GET /db/files POST /db/save POST /db/test POST /db/remove
GET /mcp-hub POST /mcp-hub/save POST /mcp-hub/remove POST /mcp-hub/check POST /mcp-hub/decide POST /mcp-hub/antigravity
GET /plugins GET /plugins/places GET /plugins/writes GET /plugins/file GET /plugins/page POST /plugins/install POST /plugins/enable POST /plugins/disable POST /plugins/update POST /plugins/remove
`.trim().split(/\s+(?=[A-Z]+ \/)/);

// Signing in and out, for anybody: auth.js looks after these itself.
const ANYBODY = ['GET /healthz', 'GET /auth/status', 'POST /auth/login', 'POST /auth/logout', 'POST /auth/logout-all', 'GET /auth/check', 'POST /auth/invite', 'POST /auth/accept'];

const RULES = new Map();
function declare(route, least, rule) {
  if (RULES.has(route)) throw new Error(`access: ${route} is declared twice`);
  RULES.set(route, Object.freeze({ least, ...rule }));
}
for (const route of ANYBODY) declare(route, 'anybody', {});
for (const [route, rule] of Object.entries(VIEWER)) declare(route, 'viewer', rule);
for (const [route, rule] of Object.entries(EDITOR)) declare(route, 'editor', rule);
for (const route of OWNER) declare(route, 'owner', {});

const CLOSED = Object.freeze({ least: 'owner' });
const ruleOf = (method, path) => RULES.get(`${method} ${path}`) || CLOSED;
const allows = (role, rule) => rule.least === 'anybody' || role === 'owner' || (rule.least !== 'owner' && RANK[role] >= RANK[rule.least]);
// What the interface may offer somebody with this role; null for the Owner, who may do anything.
const routesFor = (role) => (role === 'owner' ? null : [...RULES].filter(([, rule]) => allows(role, rule)).map(([route]) => route));

// The events a page of a person gets, and what of them: everything not named here is left out.
const about = (key, kind) => (data, view) => (data && view[kind](data[key]) ? data : undefined);
const EVENTS = {
  sessions: (data, view) => (Array.isArray(data) ? data.filter((s) => view.ws(s.workspaceId)) : undefined),
  workspace: (data, view) => (view.project(data.projectId) ? workspaceShown(data, view) : undefined),
  // The workspace is gone, so whose it was cannot be asked any more; an id is all there is.
  'workspace-removed': (data) => ({ id: data.id }),
  project: (data, view) => (view.project(data.id) ? projectShown(data, view) : undefined),
  'project-removed': about('id', 'named'),
  notice: about('workspaceId', 'ws'),
  git: about('ws', 'ws'), checkpoint: about('ws', 'ws'), timeline: about('ws', 'ws'), chat: about('ws', 'ws'), 'check-run': about('ws', 'ws'),
  checks: about('project', 'project'), task: about('project', 'project'), 'task-removed': about('project', 'project'), message: about('project', 'project'),
  artifacts: about('ws', 'ws'), drops: about('ws', 'ws'), 'mcp-hub': () => undefined, 'crew-proposal': () => undefined, // the Owner's
  database: (data, view) => (view.project(String(data.scope).replace(/^p:/, '')) ? data : undefined),
  crew: (data, view) => (view.crew(data.id) ? crewShown(data, view) : undefined),
  'crew-removed': (data) => ({ id: data.id }),
  company: (data, view) => (view.company(data.id) ? companyShown(data) : undefined),
  'company-removed': (data) => ({ id: data.id }),
  mission: about('project', 'project'), 'mission-removed': about('project', 'named'), 'mission-activity': about('mission', 'mission')
};
// What only the module that keeps them can place: provide(kind, fn(value, view) -> shared?).
const KINDS = ['task', 'mission', 'crew', 'company', 'artifact', 'upload', 'drop', 'request', 'offer'];

// parts: { cfg, projects, workspaces }. person: { user, role, projects } from auth.js.
function createAccess({ cfg, projects, workspaces }) {
  const provided = new Map(); // a kind nobody provides is shared with nobody
  const stateDir = realpathSoft(cfg.stateDir);
  // A project that holds ghostdev's own folder holds its keys: it is never shared.
  const shareable = (project) => !!project && !inside(project.path, stateDir);

  function viewOf(person) {
    const named = new Set(person.projects);
    const view = {
      id: person.id,
      role: person.role,
      named: (id) => typeof id === 'string' && named.has(id),
      project: (id) => view.named(id) && shareable(projects.get(id)),
      ws(id) {
        const found = typeof id === 'string' ? workspaces.get(id) : null;
        return !!found && !found.role && view.project(found.projectId);
      },
      session(name) {
        const m = typeof name === 'string' ? SESSION_RE.exec(name) : null;
        return !!m && view.ws(m[1]);
      },
      // Is this real path below a folder of theirs?
      holds: (path) => typeof path === 'string' && foldersOf(person).some((folder) => inside(folder, path))
    };
    for (const kind of KINDS) {
      view[kind] = (value) => typeof value === 'string' && value !== '' && provided.has(kind) && provided.get(kind)(value, view) === true;
    }
    return view;
  }

  // The folders of the projects shared with a person and of their workspaces: real paths.
  function foldersOf(person) {
    const view = viewOf(person);
    return [
      ...person.projects.filter(view.project).map((id) => projects.get(id).path),
      ...workspaces.list().filter((w) => w.path && view.project(w.projectId)).map((w) => w.path)
    ].map(realpathSoft);
  }

  // Before a handler. Returns what to do with its answer, or null when it goes out as it is.
  async function authorize(req, method, path, query) {
    const person = req.person;
    if (!person || person.role === 'owner') return null;
    const rule = ruleOf(method, path);
    if (rule.least === 'anybody') return null;
    if (!allows(person.role, rule)) throw refuse(403, `your role (${person.role}) does not allow this`, 'auth.role', { role: person.role, needs: rule.least });
    const view = viewOf(person);
    // The same answer for what is not shared and for what does not exist.
    const one = (kind, value) => { if (!view[kind](value)) throw refuse(403, 'that is not shared with you', 'auth.notShared'); };
    let body = null;
    if (rule.b) {
      await bufferBody(req, MAX_BODY);
      body = await readJson(req, MAX_BODY);
    }
    let named = 0;
    for (const [source, keys] of [[(key) => query.get(key), rule.q], [(key) => body[key], rule.b]]) {
      for (const [key, kind] of Object.entries(keys || {})) {
        const value = source(key);
        if (value === undefined || value === null || value === '') {
          if (!kind.endsWith('?')) throw refuse(403, `${key} is required`, 'auth.notShared');
          continue;
        }
        if (kind !== 'any') one(kind.replace('?', ''), value);
        named += 1;
      }
    }
    if (rule.check) rule.check(body, one);
    if (rule.files) req.folders = foldersOf(person);
    else if (!rule.open && !named) throw refuse(403, 'say which workspace this is about', 'auth.notShared');
    req.eventFor = (type, data) => (Object.prototype.hasOwnProperty.call(EVENTS, type) && data ? EVENTS[type](data, view) : undefined);
    return rule.only ? (answer) => (plain(answer) || Array.isArray(answer) ? rule.only(answer, view) : answer) : null;
  }

  return {
    authorize, shareable, viewOf,
    provide(kind, fn) {
      if (!KINDS.includes(kind)) throw new Error(`access: no kind ${kind}`);
      provided.set(kind, fn);
    }
  };
}

module.exports = { createAccess, KINDS, RULES, EVENTS, ruleOf, routesFor, allows };
