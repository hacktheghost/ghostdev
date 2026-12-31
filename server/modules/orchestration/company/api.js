'use strict';
// Companies, put together: the routes of the UI (/companies*), the ones the chief's CLI calls
// from inside its cycle (/agent/company*), and what the missions ask of a company.
const { coded } = require('../common');
const { createCompanies } = require('./index');
const { templates } = require('./templates');
const { DEFAULTS } = require('./model');

const BODY = 64 * 1024;
const SETUP_BODY = 2 * 1024 * 1024; // several crews with long instructions

// ctx: { app, crews, missions, messages, roles, conclude, kickQueue }
function createCompanySystem(ctx) {
  const { app, roles } = ctx;
  const { HttpError } = app;
  const companies = createCompanies(ctx);

  const get = (path, handler) => app.route('GET', path, coded(HttpError, async (req, res, query) => handler(query)));
  const post = (path, handler, cap = BODY) => app.route('POST', path, coded(HttpError, async (req) => handler(await app.readJson(req, cap))));

  get('/companies', () => companies.list());
  get('/companies/get', (query) => companies.get(query.get('id')));
  get('/companies/cycles', (query) => ({ cycles: companies.cycles(query.get('id'), query.get('limit')), digests: companies.digests(query.get('id')) }));
  get('/companies/report', (query) => companies.reportText(query.get('id')));
  get('/companies/templates', () => ({ templates: templates(roles), defaults: DEFAULTS }));
  post('/companies/preview-rhythm', companies.preview);
  post('/companies/create', companies.create);
  post('/companies/setup', companies.setup, SETUP_BODY);
  post('/companies/update', companies.update);
  post('/companies/delete', companies.remove);
  post('/companies/pause', companies.pause);
  post('/companies/resume', companies.resume);
  post('/companies/kill', companies.kill);
  post('/companies/cycle', companies.runNow);
  post('/companies/plan/decide', companies.decide);
  post('/companies/message', companies.tell);
  post('/companies/objectives/save', companies.saveObjective);
  post('/companies/objectives/remove', companies.removeObjective);

  const { agent } = companies;
  app.agentRoute('GET', '/agent/company', coded(HttpError, async (req, res, query, who) => agent.brief(who.workspaceId)));
  for (const name of ['assign', 'skip', 'drop', 'progress', 'submit']) {
    app.agentRoute('POST', `/agent/company/${name}`, coded(HttpError, async (req, res, query, who) => agent[name](who.workspaceId, await app.readJson(req, BODY))));
  }
  return companies;
}

module.exports = { createCompanySystem };
