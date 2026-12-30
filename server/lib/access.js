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
 *   q, b    { key: kind } of the query or the JSON body: ws, session, project, task. Every one
 *           that is there has to be shared; "?" after the kind: it may be missing, but one of the
 *           rule's keys has to be there
 *   files   the handler gets the shared folders only (req.person, lib/routes.js)
 *   open    about nobody's work
 *   check   (body, one) more to look at; `one(kind, value)` throws unless it is shared
 *   only    (answer, view) what of the answer is shown
 */
const ws = { q: { ws: 'ws' } }, inBody = { b: { ws: 'ws' } }, byId = { b: { id: 'ws' } }, task = { b: { id: 'task' } };
const either = { q: { ws: 'ws?', project: 'project?' } }, eitherBody = { b: { ws: 'ws?', project: 'project?' } };
const files = { files: true };
const list = (keep, shape) => ({ only: (answer, view) => answer.filter((item) => keep(item, view)).map((item) => (shape ? shape(item, view) : item)) });

const projectShown = ({ id, name, path, defaultBase, setup, created }, view) => (view.role === 'editor' ? { id, name, path, defaultBase, setup, created } : { id, name, path, defaultBase, setup: null, created });
// How an agent is started can hold what the Owner typed there; a Viewer starts none.
const agentShown = (agent, view) => (view.role === 'editor' ? agent : { id: agent.id, name: agent.name, builtin: agent.builtin, provider: agent.provider, capabilities: agent.capabilities, available: agent.available });
const statsShown = ({ label, version, files: on, filesRw, touchScroll, ts }, view) => ({ label, version, files: on, filesRw: filesRw && view.role === 'editor', fetchUrl: false, touchScroll, ts });

const VIEWER = {
  'GET /events': { open: true }, // cut event by event: eventFor()
  'GET /stats': { open: true, only: statsShown },
  'GET /agents': { open: true, ...list(() => true, agentShown) },
  'GET /sessions': { open: true, ...list((s, view) => view.ws(s.workspaceId)) },
  'GET /workspaces': { open: true, ...list((w, view) => view.project(w.projectId)) },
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
  'GET /tasks': { q: { project: 'project' } }, 'GET /tasks/get': { q: { id: 'task' } }, 'GET /messages': { q: { project: 'project' } }
};

const EDITOR = {
  'GET /shells': { open: true },
  'GET /agents/models': { open: true },
  'GET /projects/refs': { q: { id: 'project' } },
  'POST /sessions/kill': { b: { s: 'session' } }, 'POST /sessions/send': { b: { s: 'session' } }, 'POST /sessions/redraw': { b: { s: 'session' } },
  // A plain folder is no project's.
  'POST /workspaces/create': { b: { projectId: 'project', parentId: 'ws?' }, check(body) { if (body.kind === 'dir') throw refuse(403, 'only the owner opens plain folders', 'auth.role', { needs: 'owner' }); } },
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
  'POST /pastes/upload': { q: { ws: 'ws?', s: 'session?' } }, 'POST /pastes/insert': { b: { s: 'session' } }
};

// Written out, so that leaving a new route out is a decision and not an oversight.
const OWNER = `
GET /usage
GET /sessions/restore POST /sessions/restore POST /sessions/restore/dismiss POST /sessions/rename POST /sessions/watching
POST /fs/reveal POST /fs/fetch-url
GET /agents/versions GET /agents/preflight GET /agents/setup-state
POST /agents/save POST /agents/delete POST /agents/setup POST /agents/setup-dismiss POST /agents/runtime
GET /projects/discover GET /projects/folders POST /projects/add POST /projects/init POST /projects/update POST /projects/remove
GET /accounts GET /accounts/flow POST /accounts/signin POST /accounts/signout POST /accounts/add POST /accounts/use POST /accounts/remove POST /accounts/key POST /accounts/key/delete
GET /people POST /people/invite POST /people/update POST /people/signout POST /people/remove GET /people/audit
GET /assistant POST /assistant/open POST /assistant/restart POST /assistant/stop POST /assistant/settings POST /assistant/confirm
GET /automations GET /automations/runs POST /automations/save POST /automations/delete POST /automations/enable POST /automations/disable POST /automations/run
POST /automations/preview-schedule POST /automations/webhook/secret
GET /browser/status GET /browser/stream GET /browser/settings POST /browser/drawn POST /browser/control POST /browser/input POST /browser/do POST /browser/stop POST /browser/settings
GET /checkpoints/settings POST /checkpoints/settings POST /checks/save POST /checks/delete POST /checks/settings
GET /drops GET /drops/state GET /drops/offer PUT /drops/chunk POST /drops/begin POST /drops/cancel POST /drops/finish POST /drops/insert POST /drops/reveal POST /drops/remove
POST /drops/decline POST /drops/offer/dismiss
GET /handoff/options GET /handoff/draft GET /handoff/list GET /handoff/get POST /handoff/start POST /handoff/feed POST /handoff/unfeed POST /handoff/remove POST /handoff/model
GET /harness GET /harness/starters GET /harness/file GET /harness/trash GET /harness/audit
POST /harness/file/save POST /harness/item/create POST /harness/item/delete POST /harness/item/restore POST /harness/settings/patch
GET /machines POST /machines/add POST /machines/update POST /machines/remove POST /machines/retry POST /machines/allow POST /machines/allow/cancel POST /machines/revoke
GET /machines/ssh/job POST /machines/ssh/add POST /machines/ssh/accept POST /machines/ssh/cancel
GET /machines/call POST /machines/call PUT /machines/call DELETE /machines/call PATCH /machines/call POST /machines/ticket
GET /fanout GET /fanout/get POST /fanout/create POST /fanout/pick POST /fanout/remove
POST /messages/read POST /pastes/remove
GET /crews GET /crews/get GET /crews/roles GET /crews/templates GET /crews/roster POST /crews/create POST /crews/update POST /crews/delete POST /crews/assign
GET /crews/missions GET /crews/missions/get GET /crews/missions/activity POST /crews/missions/stop POST /crews/missions/resume POST /crews/missions/remove
GET /crews/requests POST /crews/requests/approve POST /crews/requests/deny
GET /preview/ports POST /preview/ticket POST /preview/options
GET /push/key POST /push/subscribe POST /push/unsubscribe POST /push/test
GET /relay POST /relay/pair POST /relay/pair/cancel POST /relay/revoke POST /relay/rotate
GET /roots POST /roots/check POST /roots/add POST /roots/remove
GET /artifacts GET /artifacts/download POST /artifacts/open POST /artifacts/remove POST /artifacts/comment POST /artifacts/comment/remove POST /artifacts/links POST /artifacts/share POST /artifacts/unshare
GET /sessions/restore/settings POST /sessions/restore/settings
GET /desktop/update POST /desktop/update POST /desktop/update/check
GET /db GET /db/files POST /db/save POST /db/test POST /db/remove POST /db/tables POST /db/table POST /db/rows POST /db/query POST /db/export
GET /plugins GET /plugins/places GET /plugins/file GET /plugins/page POST /plugins/install POST /plugins/enable POST /plugins/disable POST /plugins/update POST /plugins/remove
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
  workspace: about('projectId', 'project'),
  // The workspace is gone, so whose it was cannot be asked any more; an id is all there is.
  'workspace-removed': (data) => ({ id: data.id }),
  project: (data, view) => (view.project(data.id) ? projectShown(data, view) : undefined),
  'project-removed': about('id', 'named'),
  notice: about('workspaceId', 'ws'),
  git: about('ws', 'ws'), checkpoint: about('ws', 'ws'), timeline: about('ws', 'ws'), chat: about('ws', 'ws'), 'check-run': about('ws', 'ws'),
  checks: about('project', 'project'), task: about('project', 'project'), 'task-removed': about('project', 'project'), message: about('project', 'project')
};

// parts: { cfg, projects, workspaces }. person: { user, role, projects } from auth.js.
function createAccess({ cfg, projects, workspaces }) {
  const tasks = { projectOf: () => null }; // set by the module that has the board
  const stateDir = realpathSoft(cfg.stateDir);
  // A project that holds ghostdev's own folder holds its keys: it is never shared.
  const shareable = (project) => !!project && !inside(project.path, stateDir);

  function viewOf(person) {
    const named = new Set(person.projects);
    const view = {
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
      task: (id) => typeof id === 'string' && view.project(tasks.projectOf(id))
    };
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
    // fn(task id) -> project id or null
    provideTasks: (fn) => { tasks.projectOf = fn; }
  };
}

module.exports = { createAccess, RULES, EVENTS, ruleOf, routesFor, allows };
