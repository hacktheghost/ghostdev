// Who is using this page, from auth/status: the owner (also with the sign-in off), an editor or
// a viewer. This only decides what is offered: the server decides what is allowed
// (server/lib/access.js), and says no whatever this file thinks.
let role = 'owner';
let user = '';
let routes = null; // what the server lets this role ask for; null: anything
const RANK = { viewer: 1, editor: 2, owner: 3 };

export function setRole(status) {
  role = status?.role in RANK ? status.role : status?.mode !== 'off' && status?.authenticated && status.role ? 'viewer' : 'owner';
  user = status?.user || '';
  routes = role === 'owner' ? null : new Set(status.routes || []);
}
export const myRole = () => role;
/** The user name; '' with the sign-in off. */
export const myName = () => user;
export const isOwner = () => role === 'owner';
/** least: 'viewer', 'editor' or 'owner'; nothing means anybody. */
export const atLeast = (least) => !least || RANK[role] >= RANK[least];

/** Whether the server would refuse this request for the role alone. path: as api.js takes it. */
export const mayAsk = (method, path) => !routes || String(path).startsWith('auth/') ||
  routes.has(`${method === 'HEAD' ? 'GET' : method} /${String(path).replace(/^\/+/, '').replace(/^api\//, '').replace(/\?.*/, '')}`);

// What a named command or panel needs, by its id; the first that fits. Nothing here: anybody.
const NEEDS = [
  ['owner', /^(project\.add|folder\.|session\.new|sessions\.all|accounts\.|providers\.|agents\.|machines\.|agent\.|machine\.|ghost\.|harness\.|browser\.|setup\.|or\.(fanout|automations?|compare|crew|company|proposals)\b)/],
  ['editor', /^(workspace\.new|terminal\.new|pane\.split|ws\.(unread|child|archive|delete)$|or\.(task|unused)$|in\.(checkpoint|runChecks)$|fg\.|chat\.stop$|view\.search$|files\.(attach|requests)$)/],
];
export const commandAllowed = (id) => atLeast(NEEDS.find(([, ids]) => ids.test(id))?.[0]);

const PANELS = { search: 'editor', 'agent-browser': 'owner', preview: 'editor' };
export const panelAllowed = (id) => atLeast(PANELS[id]);
const SECTIONS = { agents: 'owner', providers: 'owner', limits: 'owner', remote: 'owner', browser: 'owner', ghost: 'owner', people: 'owner', mcp: 'owner', machine: 'owner' };
export const sectionAllowed = (id) => atLeast(SECTIONS[id]);
