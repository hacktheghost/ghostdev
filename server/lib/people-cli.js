'use strict';
// `ghostdev auth people|invite|add|role|reset|revoke|sign-out|audit`: what the Owner does with people, on
// the files themselves (people.js). A running server reads them again within a second.
const fs = require('fs');
const P = require('path');
const People = require('./people');
const audit = require('./audit');
const { inside, realpathSoft } = require('./paths');

const USAGE = 'usage: ghostdev auth people | invite NAME --role editor|viewer --project NAME[,NAME] [--hours N] | add NAME --role editor|viewer --project NAME[,NAME] | reset NAME [--hours N] | role NAME editor|viewer [--project NAME[,NAME]] | sign-out NAME | revoke NAME | audit';
const EDITOR_WARNING = 'An editor works in real terminals, which run as the user of this server: they can reach every file and program\nthat user can, in every project, not only the shared ones. Make editors only of people you would give that account.\n';
const ACTIONS = ['people', 'invite', 'add', 'role', 'reset', 'sign-out', 'revoke', 'audit'];

const pad = (text, width) => String(text).padEnd(width);
const day = (at) => (at ? new Date(at).toISOString().replace(/\.\d+Z$/, 'Z') : '-');

function projectsOf(stateDir) {
  try {
    const list = JSON.parse(fs.readFileSync(P.join(stateDir, 'state.json'), 'utf8')).data.projects;
    return (Array.isArray(list) ? list : Object.values(list || {})).filter((p) => p && p.id && p.path);
  } catch (e) { return []; }
}

// { words, flags, stateDir, owner (its credentials or null), proxied: a proxy signs people in, checkUser }
function run({ words, flags, stateDir, owner, proxied = false, checkUser }) {
  const fail = (message) => Object.assign(new Error(message), { usage: true });
  const [action, name, given] = words;
  if (words.length > (action === 'role' ? 3 : ['people', 'audit'].includes(action) ? 1 : 2)) throw fail(USAGE);
  if (!owner) throw fail('set the password of the owner first: ghostdev auth set-password');
  if (proxied && ['invite', 'reset'].includes(action)) throw fail('a proxy signs people in here, without links or passwords: ghostdev auth add NAME --role editor|viewer --project NAME[,NAME]');
  if (!proxied && action === 'add') throw fail('"add" is for a server whose proxy signs people in (GHOSTDEV_AUTH=proxy): use ghostdev auth invite');
  const projects = projectsOf(stateDir);
  const nameOf = (id) => (projects.find((p) => p.id === id) || { name: `(${id}, gone)` }).name;

  function idsOf(text) {
    return String(text).split(',').map((s) => s.trim()).filter(Boolean).map((wanted) => {
      const found = projects.filter((p) => p.id === wanted || p.name === wanted);
      if (!found.length) throw fail(`no project "${wanted}" (there are: ${projects.map((p) => p.name).join(', ') || 'none'})`);
      if (found.length > 1) throw fail(`several projects are called "${wanted}": use the id (${found.map((p) => p.id).join(', ')})`);
      if (inside(realpathSoft(found[0].path), realpathSoft(stateDir))) throw fail(`"${wanted}" holds the folder with ghostdev's own keys, so it cannot be shared`);
      return found[0].id;
    });
  }
  const data = People.readPeople(stateDir);
  const person = () => {
    const found = name && data.people.find((p) => People.sameName(p.user, name));
    if (!found) throw fail(name ? `no user "${name}"` : USAGE);
    return found;
  };

  if (action === 'people') {
    const rows = [[owner.user, 'owner', '(everything)'], ...data.people.map((p) => [p.user, p.role, p.projects.map(nameOf).join(', ')]),
      ...data.invites.filter((i) => i.expires > Date.now()).map((i) => [i.user, i.role, `${i.projects.map(nameOf).join(', ')} (${i.person ? 'new password' : 'invited'}, until ${day(i.expires)})`])];
    return rows.map(([user, role, what]) => `${pad(user, 24)} ${pad(role, 7)} ${what}\n`).join('');
  }
  if (action === 'audit') {
    return audit.list(stateDir, 100).reverse().map(({ at, user, role, action: what, status, ...rest }) =>
      `${day(at)} ${pad(user, 20)} ${pad(role, 7)} ${status} ${what} ${Object.entries(rest).map(([k, v]) => `${k}=${v}`).join(' ')}`.trimEnd() + '\n').join('') || 'nothing yet.\n';
  }
  if (action === 'invite') {
    if (!name || !flags.role || !flags.project) throw fail(USAGE);
    try { checkUser(name); } catch (e) { throw fail(e.message); }
    const { invite, token } = People.invite(stateDir, { user: name, role: flags.role, projects: idsOf(flags.project), hours: flags.hours === undefined ? undefined : flags.hours, owner: owner.user });
    return `${invite.role === 'editor' ? `${EDITOR_WARNING}\n` : ''}Give ${name} this link, once and over a channel you trust. It is ghostdev's address followed by:\n\n  /#invite=${token}\n\nIt works once, until ${day(invite.expires)}, and is not shown again.\n`;
  }
  if (action === 'add') {
    if (!name || !flags.role || !flags.project) throw fail(USAGE);
    try { checkUser(name); } catch (e) { throw fail(e.message); }
    const added = People.add(stateDir, { user: name, role: flags.role, projects: idsOf(flags.project), owner: owner.user });
    return `${added.role === 'editor' ? `${EDITOR_WARNING}\n` : ''}${name} is ${added.role} now: whoever the proxy signs in as exactly "${name}".\n`;
  }
  const { id, user } = person();
  if (action === 'reset') {
    const { invite, token } = People.reset(stateDir, id, { hours: flags.hours });
    return `The password of ${user} does not work any more. Give them this link, once and over a channel you trust. It is ghostdev's address followed by:\n\n  /#invite=${token}\n\nIt works once, until ${day(invite.expires)}, and is not shown again.\n`;
  }
  if (action === 'role') {
    if (!given) throw fail(USAGE);
    People.change(stateDir, id, { role: given, projects: flags.project === undefined ? undefined : idsOf(flags.project) });
    return `${given === 'editor' ? `${EDITOR_WARNING}\n` : ''}${user} is ${given} now${proxied ? '' : ', and has to sign in again'}.\n`;
  }
  if (action === 'sign-out') { People.signOut(stateDir, id); return proxied ? `what ${user} had open is closed. They are signed in at the proxy, and can come back until you revoke them.\n` : `every session of ${user} is signed out.\n`; }
  People.remove(stateDir, id);
  return `${user} is removed and signed out. Programs they left running in a terminal go on: end those in ghostdev.\n`;
}

module.exports = { ACTIONS, run };
