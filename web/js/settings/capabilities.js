// "What agents can do": the list every session starts with, for the user (GET capabilities). The
// texts come from the server, from the same catalogue the agents read.
import { h } from '../core/dom.js';
import { get } from '../core/api.js';
import { addStrings, lang, onLang, t } from '../i18n/index.js';
import { openSettings, registerSection } from './surface.js';
import { COMMANDS } from '../app/commands.js';
import strings from '../i18n/proposals.js';

let topics = null;
let list = null;
const said = (value) => value[lang()] || value.en;

function row(topic) {
  const who = topic.audience === 'agent' ? null : t('ca_w_' + topic.audience);
  return h('div', { class: 'cap-row', dataset: { topic: topic.id } },
    h('div', { class: 'cap-top' }, h('strong', { text: said(topic.title) }),
      topic.audience === 'user' ? null : h('span', { class: 'chip' + (topic.asks === 'user' ? ' warn' : ''), text: t('ca_a_' + topic.asks) }),
      who ? h('span', { class: 'chip', text: who }) : null),
    h('p', { class: 'muted', text: said(topic.what) }),
    topic.say.length && topic.audience === 'agent' ? h('p', { class: 'cap-say' }, h('span', { class: 'muted', text: t('ca_say') + ': ' }), `“${topic.say.find((s) => (/[áéíóúñ¿]| (un|para|el|la|que) /.test(s)) === (lang() === 'es')) || topic.say[0]}”`) : null,
    topic.audience === 'user' ? null : h('details', null, h('summary', { text: t('ca_commands') }),
      h('ul', { class: 'cap-commands' }, topic.commands.map((c) => h('li', null, h('code', { text: 'ghostdev ' + c.use.replace(/\s+/g, ' ') }), h('span', { class: 'muted', text: c.text })))),
      topic.tools.length ? h('p', { class: 'muted cap-tools' }, 'MCP: ', h('code', { text: topic.tools.join(', ') })) : null));
}
const paint = () => { if (list && topics) list.replaceChildren(...topics.map(row)); };

async function load() {
  if (topics) return;
  try { topics = (await get('capabilities')).topics; } catch { return; } // an older server
  paint();
}

export function init() {
  addStrings(strings);
  list = h('div', { class: 'cap-list' });
  registerSection({ id: 'capabilities', title: 'ca_title', icon: 'terminal', order: 45, shown: load,
    build: (el) => el.append(h('p', { class: 'muted', 'data-i18n': 'ca_note', text: t('ca_note') }), list) });
  COMMANDS.push({ id: 'capabilities.open', title: () => t('ca_title'), icon: 'terminal', run: () => openSettings('capabilities') });
  onLang(paint);
}
