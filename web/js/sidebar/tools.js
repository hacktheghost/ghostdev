// The foot of the sidebar: the views that are not a workspace (overview, task board, crews,
// companies, issues, automations, agent setup), by how often they are opened. Each button runs a
// palette command, and shows only when that command applies, so nothing here leads to an empty place.
import * as store from '../core/store.js';
import { $, h, icon } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { COMMANDS, applies } from '../app/commands.js';
import * as wb from '../workbench/index.js';

const TOOLS = [
  ['in.overview', 'toolOverview'],
  ['or.board', 'toolBoard'],
  ['or.crews', 'toolCrews'],
  ['or.companies', 'toolCompanies'],
  ['or.proposals', 'toolProposals'],
  ['fg.issues', 'toolIssues'],
  ['or.automations', 'toolAutomations'],
  ['harness.open', 'toolAgentSetup'],
  ['or.unused', 'toolUnused'],
];

let closeDrawer = () => {};
let pending = false;

function renderNow() {
  pending = false;
  const root = $('side-tools');
  const buttons = [];
  for (const [id, label] of TOOLS) {
    const command = COMMANDS.find((c) => c.id === id);
    // `side`: worth a place here only at times; `badge`: a number beside it.
    if (!command || !applies(command) || (command.side && !command.side())) continue;
    const n = command.badge ? command.badge() : 0;
    buttons.push(h('button', { type: 'button', class: 'side-tool', title: command.title(), onclick: () => { closeDrawer(); command.run(); } },
      icon(command.icon), h('span', { text: t(label) }), n ? h('span', { class: 'side-tool-n', text: n > 99 ? '99+' : String(n) }) : null));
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
