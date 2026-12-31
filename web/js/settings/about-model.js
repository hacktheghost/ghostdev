// What About shows, worked out without a DOM (test/about.test.js).
import { fold } from '../core/format.js';

/** The text for a support request: English, whatever the interface speaks. What the server left out for this role is left out here. */
export function diagnosticsText(d, { agent = '', language = '', size = '', role = '' } = {}) {
  const system = d.system && [d.system.name, `${d.system.platform} ${d.system.release}`, d.system.arch].join(', ');
  const agents = d.agents && (d.agents.map((a) => `${a.name} ${a.version || '(version unknown)'}${a.broken ? ' (does not start)' : ''}`).join('; ') || 'none found');
  return [
    [d.product, d.version + (d.commit ? ` (${d.commit})` : '')],
    ['Desktop app', d.desktop && d.desktop.version + (d.desktop.package ? ` (${d.desktop.package})` : '')],
    ['System', system],
    ['Node', d.node],
    ['Terminals', d.terminal],
    ['Interface', d.interface],
    ['Sign-in', d.signIn],
    ['Agents', agents],
    ['Role', role],
    ['Browser', agent],
    ['Window', [size, language].filter(Boolean).join(', ')],
  ].filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join('\n');
}

/** Markdown whose links to documents of the repository are only their words: there is nothing here to open. */
export const plainLinks = (text) => text.replace(/\[([^\]]+)\]\((?!https?:)[^)\s]+\)/g, '$1');

/** An entry of the changelog as its headline and the rest: up to the first ":" or "." outside code and brackets. */
export function headline(entry) {
  const text = plainLinks(entry);
  let code = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '`') code = !code;
    else if (code) continue;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (!depth && (c === ':' || c === '.') && (i + 1 === text.length || text[i + 1] === ' ')) {
      const rest = text.slice(i + 1).trim();
      return { head: text.slice(0, i), rest: rest && rest[0].toUpperCase() + rest.slice(1) };
    }
  }
  return { head: text, rest: '' };
}

/** Components by group, only those whose name, licence or group's name has every word of `query`. */
export function noticeGroups(components, query, nameOf) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const groups = new Map();
  for (const c of components) {
    const about = fold(`${c.name} ${c.version || ''} ${c.license || ''} ${nameOf(c)}`);
    if (!words.every((w) => about.includes(w))) continue;
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  return [...groups];
}
