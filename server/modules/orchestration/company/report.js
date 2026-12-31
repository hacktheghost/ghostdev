'use strict';
// The report of a cycle and the weekly digest: made by the server from what the missions did, so
// that each line has a mission behind it. What the chief wrote goes along, marked as its words.
const { clip, oneLine } = require('../common');

const TELEGRAM_MAX = 3500;
const missionLine = (m) => ({
  mission: m.id, title: m.title, project: m.project, status: m.status, crew: m.crew,
  department: m.company ? m.company.department : null, objective: m.company ? m.company.objective : null, summary: clip(oneLine(m.summary || ''), 300)
});

// parts: { missions: since the last report, open, items, needs, spend, words, at, since }
function build({ kind, missions, open, items, needs, spend, words, at, since }) {
  const ended = missions.filter((m) => ['done', 'failed', 'stopped'].includes(m.status));
  return {
    kind, at, since,
    moved: ended.filter((m) => m.status === 'done').map(missionLine),
    blocked: ended.filter((m) => m.status !== 'done').concat(open.filter((m) => m.leadGone)).map(missionLine),
    open: open.filter((m) => !m.leadGone).map(missionLine),
    started: items.filter((i) => i.state === 'started').map((i) => ({ item: i.id, mission: i.mission, title: i.title, department: i.department, objective: i.objective })),
    waiting: items.filter((i) => i.state === 'waiting').map((i) => ({ item: i.id, title: i.title, department: i.department, brakes: i.hold || [] })),
    needs, spend, words: words || ''
  };
}

// Plain text for Telegram and the command line. `names`: { department(id), chief }
function toText(r, { title, names }) {
  const line = (m) => `- ${m.mission} ${m.title}${m.department ? ` (${names.department(m.department)})` : ''}`;
  const part = (head, items) => (items.length ? [`${head}:`, ...items] : []);
  const s = r.spend;
  const text = [
    title,
    ...part('Done', r.moved.map(line)),
    ...part('Blocked or failed', r.blocked.map((m) => `${line(m)}: ${m.status}`)),
    ...part('Started', r.started.map(line)),
    ...part('Held back', r.waiting.map((i) => `- ${i.title}: ${i.brakes.map((b) => b.message).join('; ') || 'waiting'}`)),
    ...part('Still open', r.open.map((m) => `${line(m)}: ${m.status}`)),
    ...part('Needs you', r.needs.map((n) => `- ${n.message}`)),
    `Spent: ${s.missions} mission(s), ${s.agents} agent(s) started${s.costUsd === null ? '' : `, ${s.costUsd.toFixed(2)} USD as their sessions report it`}`,
    ...(s.usage.length ? [`Usage: ${s.usage.map((u) => `${u.name} ${u.label} ${u.pct} %`).join(', ')}`] : []),
    ...(r.words ? ['', `${names.chief} (the chief's words):`, r.words] : [])
  ].join('\n');
  return clip(text, TELEGRAM_MAX);
}

module.exports = { build, toText, missionLine };
