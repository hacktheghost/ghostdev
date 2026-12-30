// What the page of a panel may ask for, over one message port (docs/plugins.md, "Messages").
// The page is third-party code: every message is checked, and a method it was not given is
// refused. Pure, so it runs under node.

export const STORE_LIMIT = 64 * 1024;
const NOTE_LIMIT = 200;
const NOTE_EVERY = 2000;

export class Refusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new Refusal(code, message); };

/** Text for a toast: one line, nothing that hides or reorders it, not too long. */
export const plain = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ').trim().slice(0, NOTE_LIMIT);

/** The context a page is given: the workspace only with that permission. */
export function contextFor({ permissions, lang, colors, workspace, project }) {
  const context = { lang, colors };
  if (permissions.includes('workspace')) {
    context.workspace = workspace ? { id: workspace.id, name: workspace.name, branch: workspace.branch || null, state: workspace.state || workspace.status || null, project: project ? { id: project.id, name: project.name } : null } : null;
  }
  return context;
}

/**
 * Answers the requests { id, method, params } of one page.
 * tools: { permissions, context(), read() -> object, write(object), notify(text), now() }.
 */
export function createBridge(tools) {
  let lastNote = -Infinity;
  const needs = (permission) => { if (!tools.permissions.includes(permission)) refuse('permission', `the plugin did not ask for the permission "${permission}"`); };
  const keyOf = (params) => {
    if (typeof params?.key !== 'string' || !params.key || params.key.length > 100) refuse('params', 'key must be a text of up to 100 characters');
    return params.key;
  };
  const methods = {
    'context.get': () => tools.context(),
    'storage.get'(params) {
      needs('storage');
      const key = keyOf(params), all = tools.read();
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
    },
    'storage.set'(params) {
      needs('storage');
      const key = keyOf(params);
      const rest = Object.entries(tools.read()).filter(([k]) => k !== key);
      let next;
      // Through JSON: what is kept is data. null or nothing forgets the key.
      try { next = JSON.stringify(Object.fromEntries(params.value === undefined || params.value === null ? rest : [...rest, [key, params.value]])); } catch (e) { refuse('params', 'value must be plain data'); }
      if (next.length > STORE_LIMIT) refuse('full', `a plugin keeps at most ${STORE_LIMIT / 1024} KB`);
      if (tools.write(JSON.parse(next)) === false) refuse('full', 'this browser has no room, or keeps nothing');
      return true;
    },
    notify(params) {
      needs('notify');
      const text = typeof params?.text === 'string' ? plain(params.text) : '';
      if (!text) refuse('params', 'text must be a text');
      if (tools.now() - lastNote < NOTE_EVERY) refuse('busy', 'one message every two seconds');
      lastNote = tools.now();
      tools.notify(text);
      return true;
    },
  };

  /** The answer to one message, or null for one that is not a request. */
  return function answer(data) {
    if (!data || typeof data !== 'object' || !['string', 'number'].includes(typeof data.id)) return null;
    try {
      if (typeof data.method !== 'string' || !Object.prototype.hasOwnProperty.call(methods, data.method)) refuse('method', 'no such method');
      return { id: data.id, result: methods[data.method](data.params) };
    } catch (e) {
      return { id: data.id, error: e instanceof Refusal ? { code: e.code, message: e.message } : { code: 'failed', message: 'it did not work' } };
    }
  };
}
