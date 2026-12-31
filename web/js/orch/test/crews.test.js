// The pure rules of the crew views: the delegation tree, state mapping, the feed and its sentences.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activityView, buildFeed, buildTree, draftChanges, draftProblems, filterFeed, flattenTree, mergeEntries, messagePreview, portraitPath, rebaseDraft, searchRoles, sessionAction, stateView, takes, toolView, useView, withLead, outlook } from '../crews/model.js';
import { reasonWords, sentence, BRIEF_KEYS, REASON_KEYS, RELEASE_KEYS } from '../crews/sentences.js';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = async (path) => (await import('data:text/javascript,' + encodeURIComponent(readFileSync(join(js, path), 'utf8')))).default;
const strings = Object.assign({}, await table('i18n/orch.js'), await table('i18n/crews.js'));
const words = (lang) => ({
  has: (key) => key in strings,
  t: (key, vars = {}) => (strings[key] ? strings[key][lang].replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) : key),
  taskTitle: (id) => (id === 't1' ? 'Greeting' : null),
  codeText: (code) => (code === 'crew.self' ? 'self' : null),
});

const row = (member, extra = {}) => ({ member, name: member, ws: null, parent: null, lead: false, state: 'not-started', stateSource: 'mission', ...extra });

test('a line in the tree is a delegation; nobody else is joined to anything', () => {
  const mission = {
    members: [
      row('lead', { ws: 'w1', lead: true }), row('builder', { ws: 'w2', parent: 'w1' }),
      row('reviewer'), row('tester'), row(null, { name: 'helper', ws: 'w3', parent: 'w2' }),
    ],
    delegations: [{ id: 'd1', from: 'w1', to: null, member: 'reviewer', state: 'queued' },
      { id: 'd2', from: 'w1', to: null, member: null, name: 'scout', state: 'pending' },
      { id: 'd3', from: 'w1', to: null, member: 'tester', state: 'rejected' }],
  };
  const { roots, unstarted } = buildTree(mission);
  assert.deepEqual(flattenTree(roots).map(({ node, level }) => [node.key, level]), [['w1', 0], ['w2', 1], ['w3', 2], ['m:reviewer', 1], ['d:d2', 1]]);
  assert.deepEqual(unstarted.map((n) => n.key), ['m:tester']);
  assert.equal(roots[0].children[1].waiting.state, 'queued');
});

test('before anybody starts, the lead stands alone and the rest are not joined', () => {
  const { roots, unstarted } = buildTree({ members: [row('lead', { lead: true }), row('b')], delegations: [] });
  assert.deepEqual([roots.map((n) => n.key), unstarted.map((n) => n.key)], [['m:lead'], ['m:b']]);
});

test('unknown is not idle, not started is not quiet, and weak readings say so', () => {
  assert.deepEqual(stateView({ state: null }), { state: null, key: 'or_cs_unknown', tone: 'unknown', weak: null });
  assert.equal(stateView({ state: 'made-up' }).tone, 'unknown');
  assert.equal(stateView({ state: 'not-started', stateSource: 'mission' }).tone, 'pending');
  assert.equal(stateView({ state: 'quiet', stateSource: 'activity' }).weak, 'activity');
  assert.equal(stateView({ state: 'busy', stateSource: 'screen' }).weak, 'screen');
  assert.equal(stateView({ state: 'busy', stateSource: 'hooks' }).weak, null);
});

test('a tool is drawn only when hooks report it, and output is not activity of hooks', () => {
  assert.equal(toolView({ toolSource: null, tool: { name: 'Bash' } }), null);
  assert.equal(toolView({ toolSource: 'hooks', tool: null }), null);
  assert.equal(toolView({ toolSource: 'hooks', tool: { name: 'Bash' } }).name, 'Bash');
  assert.equal(activityView({ lastActivityAt: null, lastActivitySource: null }), null);
  assert.deepEqual(activityView({ lastActivityAt: 5, lastActivitySource: 'terminal' }), { at: 5, weak: true });
});

const entries = [
  { seq: 1, at: 10, type: 'delegated', from: { ws: 'w1', member: 'lead', name: 'lead' }, to: { member: 'builder', name: 'builder', ws: null }, task: 't1', title: 'Greeting', brief: 'Write it.' },
  { seq: 2, at: 11, type: 'message', id: 'm1', recipient: 'w2', from: { ws: 'w1', name: 'lead' }, to: { ws: 'w2', name: 'builder' }, state: 'queued', code: 'crew.task', text: 'x' },
  { seq: 3, at: 12, type: 'started', member: { ws: 'w2', member: 'builder', name: 'builder' }, ws: 'w2', task: 't1' },
  { seq: 4, at: 13, type: 'message', id: 'm1', recipient: 'w2', from: { ws: 'w1', name: 'lead' }, to: { ws: 'w2', name: 'builder' }, state: 'delivered', code: 'crew.task', text: 'x' },
  { seq: 5, at: 14, type: 'tool', member: { ws: 'w2', name: 'builder' }, name: 'Bash', summary: 'ls' },
];

test('one message is one line whose mark moves, and a delegation learns when it started', () => {
  const items = buildFeed(entries);
  assert.deepEqual(items.map((i) => i.entry.type), ['delegated', 'message', 'started', 'tool']);
  assert.deepEqual(items[1].times, { queued: 11, delivered: 13 });
  assert.equal(items[1].at, 11);
  assert.equal(items[0].started.ws, 'w2');
  const later = buildFeed([...entries, { seq: 6, at: 15, type: 'approval', state: 'denied', task: 't1', by: 'human' }]).at(-1);
  assert.equal(later.title, 'Greeting');
});

test('filters: tools only when asked, and a member matches by workspace or membership', () => {
  const items = buildFeed(entries);
  assert.equal(filterFeed(items).some((i) => i.entry.type === 'tool'), false);
  assert.deepEqual(filterFeed(items, { group: 'agents' }).map((i) => i.entry.type), ['tool']);
  assert.deepEqual(filterFeed(items, { member: 'm:builder', group: 'delegation' }).map((i) => i.entry.type), ['delegated', 'started']);
  assert.deepEqual(filterFeed(items, { member: 'w9' }), []);
});

test('entries are appended once, in order, and a hole is noticed', () => {
  const have = [{ seq: 1 }, { seq: 2 }];
  assert.equal(mergeEntries(have, [{ seq: 2 }, { seq: 3 }]).last, 3);
  assert.equal(mergeEntries(have, [{ seq: 5 }]).gap, true);
  assert.equal(have.length, 3);
});

test('every activity type of the contract reads as a sentence in four languages', () => {
  const who = { ws: 'w2', member: 'b', name: 'builder' };
  const all = [
    { type: 'assigned', by: 'human', title: 'T', to: who }, { type: 'delegated', from: who, to: who, task: 't1' },
    { type: 'spawned', from: who, child: who, task: 't1' }, { type: 'started', member: who }, { type: 'started', member: who, restarted: true },
    { type: 'start-failed', member: who, message: 'no' }, { type: 'status', from: 'running', to: 'done', by: 'server', reason: 'lead.removed' },
    { type: 'stopped', by: 'human' }, { type: 'resumed', by: 'human' }, { type: 'task', task: 't1', from: null, to: 'doing', by: who },
    { type: 'task', task: 't9', from: 'doing', to: 'deleted', by: 'human' }, { type: 'message', from: who, to: 'human', state: 'read', text: 'hi' },
    { type: 'member-state', member: who, state: null, stateSource: null }, { type: 'tool', member: who, name: 'Bash', subagent: true },
    { type: 'check', member: who, name: 'test', state: 'failed' }, { type: 'reported', member: who, to: 'human', result: 'ok' },
    { type: 'approval', state: 'requested', from: who, to: who }, { type: 'approval', state: 'granted', by: 'human', task: 't1' },
    { type: 'approval', state: 'denied', by: 'human', task: 't1', note: 'no' }, { type: 'refused', member: who, action: 'spawn', reason: 'crew.self' },
    { type: 'cancelled', member: who, task: 't1', reason: 'cancelled by lead' }, { type: 'lost', member: who, task: 't1', reason: 'exited' },
    { type: 'lead-gone', member: who }, { type: 'woken', member: who, by: 'human', how: 'briefing' }, { type: 'archived', member: who, by: 'server', branch: 'b' },
    ...['idle', 'mission', 'ended', 'lead', 'user'].map((rule) => ({ type: 'released', member: who, by: 'server', rule, sessions: 1, uncommitted: 2 })),
  ];
  for (let lang = 0; lang < 4; lang++) {
    for (const entry of all) {
      const said = sentence({ entry }, words(lang));
      assert.ok(said.text && !/\{\w+\}|undefined|\bor_|\[object/.test(said.text), entry.type + ': ' + said.text);
    }
    for (const key of [...BRIEF_KEYS, ...REASON_KEYS, ...RELEASE_KEYS]) assert.ok(strings[key]?.[lang], key);
  }
  assert.equal(reasonWords('something new', words(0)), 'something new');
  assert.equal(reasonWords('cancelled by ana', words(0)), 'cancelled by ana');
  assert.equal(sentence({ entry: all[19] }, words(0)).detail, 'self');
});

test('a card says when a session is closed, and offers what can be done about it', () => {
  const open = { status: 'running' }, over = { status: 'done' };
  const at = Date.now();
  assert.equal(useView({ ws: null, releaseAt: at }), null);
  assert.equal(useView({ ws: 'a', idleSince: at, releaseHold: 'work' }), null, 'its state says why it stays');
  assert.deepEqual(useView({ ws: 'a', idleSince: at, releaseHold: 'never' }), { kind: 'idle', at });
  assert.deepEqual(useView({ ws: 'a', idleSince: at, releaseAt: at + 5 }), { kind: 'closes', at: at + 5 });
  assert.deepEqual(useView({ ws: 'a', released: { at, rule: 'idle', by: 'server', uncommitted: null } }), { kind: 'released', at, rule: 'idle', by: 'server', dirty: 0 });
  assert.equal(sessionAction({ ws: 'a', state: 'waiting', session: 's' }, open), 'release');
  assert.equal(sessionAction({ ws: 'a', state: 'released', released: { at } }, over), 'wake');
  assert.equal(sessionAction({ ws: 'a', state: 'waiting', session: 's', lead: true }, open), null, 'the lead of an open mission stays');
  assert.equal(sessionAction({ ws: 'a', state: 'waiting', session: 's', lead: true }, over), 'release');
  assert.equal(sessionAction({ ws: 'a', state: 'archived', released: { at } }, over), null, 'an archived workspace is restored first');
  assert.equal(sessionAction({ ws: 'a', state: 'ended', session: null }, open), null);
});

test('a draft has exactly one lead and unique names before the server is asked', () => {
  const m = (name, lead) => ({ name, role: 'r', lead });
  assert.deepEqual(draftProblems({ name: 'C', members: [m('a', true), m('b', false)] }), []);
  assert.equal(draftProblems({ name: 'C', members: [m('a', false)] })[0].code, 'crew.lead');
  assert.equal(draftProblems({ name: 'C', projects: [], members: [m('a', true)] })[0].code, 'crew.projects');
  assert.deepEqual(draftProblems({ name: 'C', projects: 'all', members: [m('a', true)] }), []);
  assert.equal(draftProblems({ name: 'C', members: [m('a', true), m('A', false)] })[0].code, 'crew.nameTaken');
  assert.equal(draftProblems({ name: 'C', members: [m('all', true)] })[0].code, 'crew.nameReserved');
  assert.deepEqual(withLead([m('a', true), m('b', false)], 1).map((x) => x.lead), [false, true]);
  assert.deepEqual(withLead([m('a', false), m('b', false)]).map((x) => x.lead), [true, false]);
});

test('roles are found by words without accents; only plain ids name a portrait', () => {
  const roles = [{ id: 'x', domain: 'd', name: { es: 'Líder técnico', en: 'Lead' }, summary: { es: 'Dirige' } }];
  assert.equal(searchRoles(roles, { query: 'lider tecnico', lang: 'es' }).length, 1);
  assert.equal(searchRoles(roles, { domain: 'other' }).length, 0);
  assert.equal(portraitPath('quality-8d'), 'assets/crew/quality-8d.webp');
  assert.equal(portraitPath('../x'), null);
});

test('a card quotes the first line of the latest message, cut to fit, and nothing when it is empty', () => {
  assert.equal(messagePreview({ text: '\n  Fix is committed \nsecond line' }), 'Fix is committed');
  assert.equal(messagePreview({ text: 'a'.repeat(200) }, 20), 'a'.repeat(19) + '…');
  assert.equal(messagePreview({ text: 'word '.repeat(10) }, 11), 'word word…');
  for (const entry of [null, {}, { text: '' }, { text: ' \n ' }]) assert.equal(messagePreview(entry), '');
});

test('a draft saves what was changed in it, and follows the crew in the rest', () => {
  const base = { id: 'c', name: 'A', description: '', projects: ['p1'], members: [{ id: 'm', name: 'Lead' }], limits: { maxActive: 4 }, approveSpawns: false, autoAllowCrewCommands: true, paused: false, updatedAt: 1 };
  const draft = structuredClone(base);
  assert.deepEqual(draftChanges(draft, base), {});
  draft.members[0].name = 'Boss';
  const crew = { ...structuredClone(base), projects: ['p1', 'p2'], paused: true, updatedAt: 2 };
  const next = rebaseDraft(draft, base, crew);
  assert.deepEqual([next.members[0].name, next.projects, next.paused, next.updatedAt], ['Boss', ['p1', 'p2'], true, 2]);
  assert.deepEqual(Object.keys(draftChanges(next, crew)), ['members'], 'the project added meanwhile is not taken back');
  assert.deepEqual(Object.keys(draftChanges({ ...base }, {})).length, 8, 'a new crew saves everything');
});

test('a crew takes missions in its projects', () => {
  assert.deepEqual([takes({ projects: 'all' }, 'p'), takes({ projects: ['p'] }, 'p'), takes({ projects: ['q'] }, 'p'), takes({ projects: ['q'] }, '')], [true, true, false, false]);
});

test('the first hour: who closes and when, in order, and how many are still at work', () => {
  const agents = [{ name: 'b', at: 20, hold: null }, { name: 'a', at: 10, hold: null }, { name: 'c', at: null, hold: 'work' }, { name: 'd', at: null, hold: 'never' }];
  const { soon, later } = outlook({ agents });
  assert.deepEqual([soon.map((a) => a.name), later], [['a', 'b'], 1]);
});
