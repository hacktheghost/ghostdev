// The foot of the sidebar: the views that are not a workspace (crews, task board, overview,
// automations, agent setup). Each button runs a palette command, and shows only when that
// command applies, so nothing here leads to an empty place.
import * as store from '../core/store.js';
import { $, h, icon } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { COMMANDS } from '../app/commands.js';
import * as wb from '../workbench/index.js';

const TOOLS = [
  ['or.crews', 'toolCrews'],
  ['or.board', 'toolBoard'],
  ['fg.issues', 'toolIssues'],
  ['in.overview', 'toolOverview'],
  ['or.automations', 'toolAutomations'],
  ['harness.open', 'toolAgentSetup'],
];

let closeDrawer = () => {};
let pending = false;

function renderNow() {
  pending = false;
  const root = $('side-tools');
  const buttons = [];
  for (const [id, label] of TOOLS) {
    const command = COMMANDS.find((c) => c.id === id);
    if (!command || (command.when && !command.when())) continue;
    buttons.push(h('button', { type: 'button', class: 'side-tool', title: command.title(), onclick: () => { closeDrawer(); command.run(); } },
      icon(command.icon), h('span', { text: t(label) })));
  }
  root.replaceChildren(...buttons);
  root.hidden = !buttons.length;
}

export function render() {
  if (pending) return;
  pending = true;
  queueMicrotask(renderNow);
}

export function init({ onNavigate }) {
  closeDrawer = onNavigate;
  for (const topic of ['projects', 'workspaces']) store.on(topic, render);
  wb.onWorkbench('select', render);
  render();
}
