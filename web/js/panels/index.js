// Registered panels (the order of their tabs is order.js). A panel is
//   { id, title(t), icon, where: 'right', badge?(ctx), mount(container, ctx), strings? }
// and mount returns { update(ctx), destroy() }. To add one: import it here and link its
// stylesheet (web/css/<id>.css) from index.html.
import { addStrings } from '../i18n/index.js';
import files from './files/index.js';
import info from './info.js';
import search from '../search/index.js';
import { render as renderTools } from '../sidebar/tools.js';

export const panels = [files, search, info];

const register = (panel, index) => {
  if (!panel?.id || panels.some((p) => p.id === panel.id)) return null;
  if (panel.strings) addStrings(panel.strings);
  panels.splice(index, 0, panel);
  return panel;
};

// A panel whose module went away while the app runs (a plugin that was turned off).
const unregister = (id) => {
  const at = panels.findIndex((p) => p.id === id);
  if (at >= 0) panels.splice(at, 1);
};

// The source control panel is optional: the app works without it.
export const ready = import('./changes.js')
  .then((module) => register(module.default, 0))
  .catch((error) => {
    console.warn('Changes panel not loaded:', error.message);
    return null;
  });

// So are activity, checks and checkpoints.
import('../insight/index.js')
  .then((module) => module.init())
  .then(renderTools)
  .catch((error) => console.warn('Insight not loaded:', error.message));

// And the harness manager (what decides how agents behave in a project).
import('../harness/index.js')
  .then((module) => module.init())
  .then(renderTools)
  .catch((error) => console.warn('Agent setup not loaded:', error.message));

// Handing work from one agent to another, reviews and limits.
import('../agents/handoff.js')
  .then((module) => module.init())
  .catch((error) => console.warn('Handoff not loaded:', error.message));

// The chat view of a session (the other face of its terminal tab) is optional too.
import('../chat/index.js')
  .then((module) => module.init())
  .catch((error) => console.warn('Chat view not loaded:', error.message));

// Orchestration (board, messages, automations, ports) is optional in the same way.
import('../orch/index.js')
  .then((module) => module.init((panel) => register(panel, panels.length)))
  .then(renderTools)
  .catch((error) => console.warn('Orchestration not loaded:', error.message));

// Issues and pull requests browser (through the configured forge provider).
import('../forge/index.js')
  .then((module) => module.init())
  .then(renderTools)
  .catch((error) => console.warn('Forge browser not loaded:', error.message));

// The browser agents drive (ghostdev browser), live, next to the ports.
const browser = import('../agent-browser/index.js')
  .then((module) => module.init((panel) => register(panel, (panels.findIndex((p) => p.id === 'preview') + 1) || panels.length)))
  .then(renderTools)
  .catch((error) => console.warn('Agent browser not loaded:', error.message));

// Databases of a workspace: tables, rows, statements.
import('../database/index.js')
  .then((module) => module.init((panel) => register(panel, panels.length)))
  .then(renderTools)
  .catch((error) => console.warn('Databases not loaded:', error.message));
// Pages and documents agents publish (ghostdev artifact), after the browser.
import('../artifacts/index.js')
  .then((module) => module.init((panel) => register(panel, panels.length)))
  .then(renderTools)
  .catch((error) => console.warn('Artifacts not loaded:', error.message));

// Files for agents: the workspaces of the sidebar take them, and requests for files show up.
import('../drop/app.js')
  .then((module) => module.init())
  .catch((error) => console.warn('Files for agents not loaded:', error.message));

// Ghost, the assistant that sees every workspace (a floating mascot and its panel).
const assistant = import('../assistant/index.js')
  .then((module) => module.init())
  .catch((error) => console.warn('Assistant not loaded:', error.message));

// Plugins: panels and themes somebody added, and the section that adds them.
const plugins = Promise.all([import('../plugins/index.js'), import('./host.js')])
  .then(([module, host]) => module.init({
    register: (panel) => { register(panel, panels.length); host.render(); },
    unregister: (id) => { unregister(id); host.render(); },
  }))
  .catch((error) => console.warn('Plugins not loaded:', error.message));

// The MCP servers every agent can use, and the calls that wait for the user.
const mcpHub = import('../mcp-hub/index.js')
  .then((module) => module.init())
  .catch((error) => console.warn('MCP hub not loaded:', error.message));

// The resource guard: the level in the bar, the Machine panel.
const machine = import('../machine/index.js')
  .then((module) => module.init())
  .catch((error) => console.warn('Machine panel not loaded:', error.message));

// What agents can do here, for the user.
const capabilities = import('../settings/capabilities.js')
  .then((module) => module.init())
  .catch((error) => console.warn('List of capabilities not loaded:', error.message));

// Settled once the modules that add a section to the settings have added it, or failed to.
export const settingsWhole = Promise.all([browser, assistant, plugins, mcpHub, machine, capabilities]);
