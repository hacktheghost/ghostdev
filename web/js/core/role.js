// Who is using this page, from auth/status: the owner (also with the sign-in off), an editor or
// a viewer. This only decides what is offered: the server decides what is allowed
// (server/lib/access.js), and says no whatever this file thinks.
let role = 'owner';
let routes = null; // what the server lets this role ask for; null: anything
const RANK = { viewer: 1, editor: 2, owner: 3 };

export function setRole(status) {
  role = status?.role in RANK ? status.role : status?.mode === 'password' && status.authenticated && status.role ? 'viewer' : 'owner';
  routes = role === 'owner' ? null : new Set(status.routes || []);
}
export const myRole = () => role;
export const isOwner = () => role === 'owner';
/** least: 'viewer', 'editor' or 'owner'; nothing means anybody. */
export const atLeast = (least) => !least || RANK[role] >= RANK[least];

/** Whether the server would refuse this request for the role alone. path: as api.js takes it. */
export const mayAsk = (method, path) => !routes || String(path).startsWith('auth/') ||
  routes.has(`${method === 'HEAD' ? 'GET' : method} /${String(path).replace(/^\/+/, '').replace(/^api\//, '').replace(/\?.*/, '')}`);

// What a named command or panel needs, by its id; the first that fits. Nothing here: anybody.
const NEEDS = [
  ['owner', /^(project\.add|session\.new|sessions\.all|accounts\.|agents\.|machines\.|agent\.|ghost\.|harness\.|browser\.|files\.(attach|requests)$|or\.(fanout|automations?|compare|office|crews?)\b)/],
  ['editor', /^(workspace\.new|terminal\.new|pane\.split|ws\.(unread|child|archive|delete)$|or\.task$|in\.(checkpoint|runChecks)$|fg\.|chat\.stop$|view\.search$)/],
];
export const commandAllowed = (id) => atLeast(NEEDS.find(([, ids]) => ids.test(id))?.[0]);

const PANELS = { search: 'editor', 'agent-browser': 'owner', preview: 'owner' };
export const panelAllowed = (id) => atLeast(PANELS[id]);
const SECTIONS = { agents: 'owner', limits: 'owner', remote: 'owner', browser: 'owner', ghost: 'owner', people: 'owner' };
export const sectionAllowed = (id) => atLeast(SECTIONS[id]);
