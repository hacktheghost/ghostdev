'use strict';
// Automations: saved prompts that start a workspace on a schedule, an interval, an event, a
// change on the forge, a webhook or a click. Routes under /automations; events `automation`,
// `automation-removed`, `automation-run`.
const { createEngine } = require('./automations/engine');
const { createPoller } = require('./automations/forge');
const { createWebhooks } = require('./automations/webhook');
const { cleanAutomation, cleanTrigger, nextDue } = require('./automations/model');
const { localZone } = require('./automations/cron');

const SAVE_BODY = 512 * 1024; // a 64 KB prompt, however escaped
const MAX_AUTOMATIONS = 100;
const PREVIEW_RUNS = 5;

exports.register = (app, options) => {
  const engine = createEngine(app, options);
  const poller = createPoller(app, engine, Object.assign({}, options, { tickMs: options && options.pollTickMs, open: options && options.openForge }));
  const webhooks = createWebhooks(app, engine, options);
  // `code` and `params` are for translation; errors passed on from the core have neither.
  const fail = (field, message, code, params = {}) => new app.HttpError(400, message, code ? { field, code, params } : { field });

  const find = (id) => {
    const a = engine.get(id);
    if (!a) throw new app.HttpError(404, 'no such automation', { code: 'automation.notFound', params: {} });
    return a;
  };
  const post = (path, handler, cap) => app.route('POST', path, async (req) => handler(await app.readJson(req, cap)));

  app.route('GET', '/automations', () => engine.list());

  // The 400 that starting the agent with these options would give, at the time of saving.
  async function checkAgent({ agent, prompt, permission, model }) {
    try { await app.agents.check(agent, { prompt, permission, model }); }
    catch (e) {
      if (e.status !== 400) throw e;
      const field = /permission/i.test(e.message) ? 'permission' : /model/i.test(e.message) ? 'model' : 'agent';
      throw fail(field, e.message);
    }
  }

  post('/automations/save', async (body) => {
    let old = body.id === undefined || body.id === null ? null : find(body.id);
    if (!old && engine.count() >= MAX_AUTOMATIONS) {
      throw new app.HttpError(409, `at most ${MAX_AUTOMATIONS} automations`,
        { limit: true, code: 'automation.limit', params: { max: MAX_AUTOMATIONS } });
    }
    const fields = cleanAutomation(body, old, fail);
    // An automation whose project was removed can still be edited or switched off.
    if ((!old || fields.project !== old.project) && !app.projects.get(fields.project)) {
      throw fail('project', 'no such project', 'project.unknown');
    }
    // Only what changed: an automation can be edited while its agent is not installed.
    if (!old || ['agent', 'model', 'permission'].some((k) => fields[k] !== old[k])) await checkAgent(fields);
    if (old) old = find(body.id); // it may have been deleted meanwhile
    return engine.save(fields, old);
  }, SAVE_BODY);

  post('/automations/delete', ({ id }) => {
    engine.remove(find(id).id);
    return { ok: true };
  });

  const toggle = (enabled) => ({ id }) => {
    const a = find(id);
    return a.enabled === enabled ? engine.view(a) : engine.save({ enabled }, a);
  };
  post('/automations/enable', toggle(true));
  post('/automations/disable', toggle(false));

  post('/automations/run', async ({ id }) => {
    const run = await engine.run(find(id).id);
    if (!run) throw new app.HttpError(409, 'the automation was deleted or the server is stopping', { code: 'automation.gone', params: {} });
    return run;
  });

  app.route('GET', '/automations/runs', (req, res, query) => engine.runs(find(query.get('id')).id));

  post('/automations/preview-schedule', (body) => {
    const trigger = cleanTrigger(body.trigger, fail);
    const next = [];
    let at = engine.now();
    while (next.length < PREVIEW_RUNS) {
      at = nextDue(trigger, at);
      if (at === null) break;
      next.push(at);
    }
    return { next, tz: trigger.tz || localZone() };
  });

  // The address of a webhook automation. Its secret comes with the first answer and with
  // `renew`, which replaces it; afterwards it cannot be read, only replaced.
  post('/automations/webhook/secret', ({ id, renew }) => {
    const a = find(id);
    if (a.trigger.type !== 'webhook') throw new app.HttpError(409, 'this automation is not started by a webhook', { code: 'automation.notWebhook', params: {} });
    return webhooks.describe(a, renew === true);
  });
  // No browser header here: webhooks.receive authenticates the request itself.
  app.hookRoute('POST', '/automations/webhook', webhooks.receive);

  const close = () => { poller.close(); webhooks.close(); engine.close(); };
  app.events.on('shutdown', () => poller.close());
  return { engine, poller, webhooks, close };
};
