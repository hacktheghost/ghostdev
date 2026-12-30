'use strict';
// What a plugin is and what it asks for, as plain data: the interface and the command line show
// this before anything is enabled. Everything comes from the files that will be used, never
// from what the plugin says about itself.
const frontmatter = require('../harness/frontmatter');
const { toolList } = require('../harness/validate');
const { kindsOf, needsProject, variablesIn } = require('./manifest');

const isScript = (bytes) => bytes.length > 1 && bytes[0] === 0x23 && bytes[1] === 0x21;

function skillView(skill, files) {
  const below = `${skill.path}/`;
  const own = [...files].filter(([path]) => path.startsWith(below));
  const { fields } = frontmatter.parse(files.get(`${below}SKILL.md`).toString('utf8'));
  const markdown = own.filter(([path]) => path.endsWith('.md')).map(([, bytes]) => bytes.toString('utf8'));
  return {
    name: skill.name,
    description: typeof fields.description === 'string' ? fields.description.replace(/\s+/g, ' ').slice(0, 1536) : '',
    files: own.map(([path, bytes]) => ({ path, name: path.slice(below.length), size: bytes.length, script: isScript(bytes) })),
    // What makes a skill more than text the agent reads.
    allowedTools: toolList(fields['allowed-tools']).map(String).slice(0, 50),
    hooks: markdown.some((text) => /^\s*["']?hooks["']?\s*:/m.test(text.split(/^---\s*$/m)[1] || '')),
    // !`command` in a skill is run when it is loaded, before the agent reads anything.
    commands: markdown.some((text) => /!`[^`\n]+`/.test(text) || /^\s*```!/m.test(text))
  };
}

function serverView({ name, config, secrets }) {
  const map = config.env || config.headers || {};
  const shown = [config.command, config.url, ...(config.args || []), ...Object.values(map)].filter(Boolean);
  return {
    name, type: config.type || 'stdio', command: config.command || '', args: config.args || [], url: config.url || '',
    values: Object.entries(map).map(([key, value]) => ({ name: key, value })),
    secrets: Object.entries(secrets).map(([key, label]) => ({ name: key, label })),
    // Read from the agent's own environment, whatever is in there under that name.
    reads: [...new Set(shown.flatMap(variablesIn))].filter((v) => !Object.prototype.hasOwnProperty.call(secrets, v))
  };
}

function review({ manifest, files, digest }) {
  const { id, name, version, description, author, homepage, license, theme, panel } = manifest;
  return {
    id, name, version, description, author, homepage, license, digest,
    kinds: kindsOf(manifest), needsProject: needsProject(manifest),
    theme: theme && { colors: theme.colors, terminal: theme.terminal },
    panel: panel && { title: panel.title, page: panel.page, size: files.get(panel.page).length, permissions: panel.permissions },
    skills: manifest.skills.map((skill) => skillView(skill, files)),
    servers: manifest.servers.map(serverView)
  };
}

module.exports = { review };
