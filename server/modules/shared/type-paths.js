'use strict';
// Putting text (the paths of files) in front of the user's cursor in a session, without Enter,
// and never into a dialog, where a key could press a button.
const { typingHazard } = require('../../lib/typing-guard');
const { SESS_RE } = require('../../lib/tmux');

// Answering one of these with a paste could press a button in it. A draft or a busy agent is
// fine: the user is the one typing.
const BLOCKING = new Set(['dialog', 'approval', 'perms']);

function createTyper(app) {
  async function sessionNamed(name) {
    const found = typeof name === 'string' && SESS_RE.test(name) && (await app.sessions.list()).find((x) => x.name === name);
    if (!found) throw new app.HttpError(404, 'no such session', { code: 'session.notFound', params: {} });
    return found;
  }

  // -> { inserted: true, text } | { inserted: false, reason }
  async function type(session, text) {
    const s = session.name;
    let hazard = session.state === 'perms' ? 'approval' : null;
    const claude = session.agent === 'claude' || session.source === 'hooks'; // its input box, whoever started it
    // Once the agent has left, what remains is a shell: nothing there to answer.
    if (!hazard && session.state !== 'shell' && (claude || (session.agent && session.agent !== 'shell'))) {
      const screen = (await app.sessions.peek(s, 60)).text;
      hazard = typingHazard(claude ? 'claude-hooks' : 'activity', screen);
    }
    if (BLOCKING.has(hazard)) return { inserted: false, reason: hazard };
    // A space keeps the path apart from what the user has already typed. It is typed on its own:
    // Claude Code trims a paste that it turns into an image.
    if (hazard === 'draft') await app.sessions.send({ s, text: ' ' });
    await app.sessions.send({ s, text, paste: true });
    return { inserted: true, text };
  }

  return { sessionNamed, type };
}

module.exports = { createTyper };
