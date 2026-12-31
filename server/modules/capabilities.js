'use strict';
// What agents can do here: the list every session starts with (GET /agent/capabilities) and the one
// the interface shows (GET /capabilities). Both only tell: what is refused is refused by its route.
const { index, topicOf, topicText, view, CATALOGUE } = require('../lib/capabilities');
const { clip, oneLine, coded } = require('./orchestration/common');

exports.register = (app) => {
  const { HttpError } = app;
  app.route('GET', '/capabilities', coded(HttpError, () => ({ topics: view() })));
  app.agentRoute('GET', '/agent/capabilities', coded(HttpError, (req, res, query) => {
    const id = query.get('topic');
    if (!id) return { text: index(), topics: CATALOGUE.topics.map((t) => ({ id: t.id, title: t.title.en, commands: t.commands.map((c) => c.use) })) };
    const topic = topicOf(id);
    if (!topic) throw new HttpError(404, `no topic "${clip(oneLine(id), 40)}": ${CATALOGUE.topics.map((t) => t.id).join(', ')}`, { code: 'capabilities.topic', params: { topic: clip(oneLine(id), 40) } });
    return { topic: id, text: topicText(topic) };
  }));
};
