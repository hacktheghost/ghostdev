'use strict';
// Routes for agents, projects and workspaces.
const { HttpError, readJson } = require('./http');

const PROMPT_BODY = 512 * 1024; // a 64 KB prompt, however escaped

function registerWork(route, { agents, projects, workspaces, gitStats }) {
  const post = (path, operation, cap) => route('POST', path, async (req) => operation(await readJson(req, cap)));

  route('GET', '/agents', () => agents.list());
  post('/agents/save', (body) => agents.save(body));
  post('/agents/delete', (body) => agents.remove(body.id));

  route('GET', '/projects', () => projects.list());
  route('GET', '/projects/discover', () => projects.discover());
  route('GET', '/projects/refs', (req, res, query) => projects.refs(query.get('id')));
  post('/projects/add', (body) => projects.add(body));
  post('/projects/update', (body) => projects.update(body));
  post('/projects/remove', async ({ id, force }) => {
    projects.require(id);
    const count = workspaces.countOfProject(id);
    if (count && force !== true) throw new HttpError(409, `the project still has ${count} workspace(s)`, { workspaces: count, code: 'project.hasWorkspaces', params: { count } });
    await workspaces.forgetProject(id);
    return projects.remove(id);
  });

  route('GET', '/workspaces', async () => {
    await gitStats.listed(workspaces.ids());
    return workspaces.list();
  });
  post('/workspaces/create', (body) => workspaces.create(body), PROMPT_BODY);
  post('/workspaces/terminal', (body) => workspaces.terminal(body), PROMPT_BODY);
  post('/workspaces/update', (body) => workspaces.update(body));
  post('/workspaces/retry', (body) => workspaces.retry(body));
  post('/workspaces/archive', (body) => workspaces.archive(body));
  post('/workspaces/restore', (body) => workspaces.restore(body));
  post('/workspaces/delete', (body) => workspaces.remove(body));
}

module.exports = { registerWork };
