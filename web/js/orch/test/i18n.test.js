// Every text the orchestration views ask for exists in the four languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODES, keyOf } from '../codes.js';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(js, path), 'utf8');
const table = async (path) => (await import('data:text/javascript,' + encodeURIComponent(read(path)))).default;

const own = Object.assign({}, ...await Promise.all(['orch', 'crews', 'companies', 'proposals', 'core-codes'].map((n) => table('i18n/' + n + '.js'))));
const shell = Object.assign({}, ...await Promise.all(['common', 'shell', 'workspaces', 'files', 'windows'].map((n) => table('i18n/' + n + '.js'))), await table('panels/changes.i18n.js'));
const sources = [...['orch', 'orch/crews', 'orch/company'].flatMap((d) => readdirSync(join(js, d)).filter((f) => f.endsWith('.js')).map((f) => d + '/' + f)), 'settings/capabilities.js', 'panels/messages.js', 'panels/preview.js', 'panels/preview-browser.js'];
const code = sources.map(read).join('\n');

// Keys built from a value: the prefix in the source, and every value it can take.
const families = {
  or_cs_: ['not_started', 'starting', 'busy', 'permission', 'waiting', 'background', 'quiet', 'error', 'ended', 'released', 'archived', 'removed', 'finished', 'unknown'],
  or_ms_: ['planning', 'running', 'review', 'done', 'stopped', 'failed'],
  or_cwd_: ['pending', 'queued', 'starting'],
  or_cw_: ['screen', 'activity'],
  or_tpl_: ['feature_squad', 'feature_squad_d', 'bugfix_pair', 'bugfix_pair_d', 'research_docs', 'research_docs_d', 'quality_8d', 'ma_diligence', 'contract_review', 'security_assessment', 'network_change', 'social_media'],
  or_crG_: ['delegation', 'messages', 'reports', 'approvals', 'mission', 'agents'],
  or_crL_: ['maxActive', 'maxActive_d', 'maxDepth', 'maxDepth_d', 'maxSpawnsPerMission', 'maxSpawnsPerMission_d'],
  or_crR_: ['after', 'after_d', 'leadAfter', 'leadAfter_d', 'archiveHelpers', 'archiveHelpers_d', 'archiveMembers', 'archiveMembers_d'],
  or_cAct_: ['delegate', 'spawn', 'report', 'say'],
  or_n_: ['session_waiting', 'session_approval', 'session_question', 'session_notice', 'session_noticeAnswered', 'session_error', 'session_finished'],
  or_st_: ['todo', 'doing', 'blocked', 'review', 'done'],
  or_emptyColumn_: ['todo', 'doing', 'blocked', 'review', 'done'],
  or_run_: ['started', 'skipped', 'failed'],
  or_by_: ['manual', 'schedule', 'interval', 'event', 'forge', 'webhook'],
  or_fg_: ['pr_opened', 'check_failed', 'review_comment', 'issue_labeled'],
  or_wh_auth_: ['signature', 'token'],
  or_wh_hint_: ['signature', 'token'],
  or_on_: ['workspace_ready', 'workspace_archived', 'notice'],
  or_level_: ['info', 'attention', 'error'],
  or_every_: ['minute', 'minute_one', 'hour', 'hour_one', 'day', 'day_one'],
  or_type_: ['schedule', 'interval', 'event', 'forge', 'webhook', 'manual'],
  or_unit_: ['minute', 'hour', 'day'],
  perm_: ['manual', 'auto', 'yolo'],
  ws_: ['creating', 'error', 'archived'],
  or_c_: [...CODES.map((c) => keyOf(c).slice(5)), 'cron_never_ever'],
  or_pf_: ['name', 'key', 'preset', 'api', 'anthropic', 'openai', 'models', 'model', 'price', 'context', 'caps', 'lowBalance', 'period'],
  or_cf_: ['minute', 'hour', 'day_of_month', 'month', 'day_of_week'],
  or_coPulse_: ['paused', 'killed', 'waiting', 'held', 'thinking', 'working', 'idle'],
  or_coDept_: ['idle', 'working', 'review', 'blocked', 'paused', 'gone'],
  or_coChief_: ['idle', 'thinking', 'held'],
  or_coPriority_: ['high', 'normal', 'low'],
  or_coStatus_: ['open', 'achieved', 'dropped'],
  or_coAutonomy_: ['proposes', 'acts', 'proposes_d', 'acts_d'],
  or_coCycle_: ['held', 'starting', 'thinking', 'proposed', 'running', 'closed', 'failed', 'cancelled', 'skipped'],
  or_coItem_: ['proposed', 'waiting', 'starting', 'started', 'vetoed', 'dropped', 'failed'],
  or_coEvery_: ['daily', 'weekdays', 'weekly', 'hours', 'manual', 'cron'],
  or_coL_: ['missionsPerCycle', 'missionsPerCycle_d', 'missionsPerDay', 'missionsPerDay_d', 'maxAgents', 'maxAgents_d', 'chiefMinutes', 'chiefMinutes_d'],
  or_cot_: ['software_product_name', 'software_product_purpose', 'software_product_product', 'software_product_product_r', 'software_product_engineering', 'software_product_engineering_r', 'software_product_quality', 'software_product_quality_r', 'software_product_docs', 'software_product_docs_r', 'software_product_o0', 'software_product_o0_m', 'software_product_o1', 'software_product_o1_m', 'software_product_o2', 'software_product_o2_m', 'software_product_o3', 'software_product_o3_m', 'content_studio_name', 'content_studio_purpose', 'content_studio_editorial', 'content_studio_editorial_r', 'content_studio_writing', 'content_studio_writing_r', 'content_studio_distribution', 'content_studio_distribution_r', 'content_studio_o0', 'content_studio_o0_m', 'content_studio_o1', 'content_studio_o1_m', 'content_studio_o2', 'content_studio_o2_m', 'homelab_operations_name', 'homelab_operations_purpose', 'homelab_operations_operations', 'homelab_operations_operations_r', 'homelab_operations_network', 'homelab_operations_network_r', 'homelab_operations_runbooks', 'homelab_operations_runbooks_r', 'homelab_operations_o0', 'homelab_operations_o0_m', 'homelab_operations_o1', 'homelab_operations_o1_m', 'homelab_operations_o2', 'homelab_operations_o2_m'],
  pr_: ['crew', 'company'],
  pr_a_: ['permission', 'agent'],
  pr_n_: ['cut', 'tools', 'agent', 'model', 'skipped', 'lead'],
  im_: ['project', 'user'],
  af_: ['same', 'changed', 'gone'],
  ca_a_: ['user', 'mode', 'never'],
  ca_w_: ['mission', 'chief', 'ghost', 'user'],
  or_ckw_: ['failing', 'running', 'started', 'notRun'],
};
// Chosen at run time, so no call names them.
const indirect = ['or_reviewBadgeOne', 'or_unreadBadgeOne'];

test('every key the views use exists', () => {
  const used = new Set([...code.matchAll(/\b(?:t|t2)\(\s*(?:[^()'"]*\?\s*)?'([A-Za-z0-9_]+)'(?:\s*:\s*'([A-Za-z0-9_]+)')?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
  for (const m of code.matchAll(/'((?:or|pr|im|af|de|ca)_[A-Za-z0-9_]+)'/g)) used.add(m[1]);
  for (const [prefix, values] of Object.entries(families)) {
    if (used.delete(prefix)) for (const value of values) used.add(prefix + value);
  }
  const missing = [...used].filter((key) => !own[key] && !shell[key] && !key.startsWith('or-'));
  assert.deepEqual(missing, []);
});

test('every table entry is used', () => {
  const unused = Object.keys(own).filter((key) => !indirect.includes(key)
    && !new RegExp('\\b' + key + '\\b').test(code)
    && !Object.entries(families).some(([prefix, values]) => values.some((v) => prefix + v === key)));
  assert.deepEqual(unused, []);
});

test('four languages, same placeholders, nothing left empty', () => {
  const holes = (text) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join();
  for (const [key, values] of Object.entries(own)) {
    assert.equal(values.length, 4, key);
    for (const value of values) {
      assert.ok(typeof value === 'string' && value.trim(), key + ' is empty');
      assert.equal(holes(value), holes(values[0]), key + ' placeholders differ');
    }
    assert.match(key, /^(or|pr|im|af|de|ca)_/, key + ' must not shadow a shell key');
    assert.ok(!shell[key], key + ' already exists in the shell');
  }
});

test('no visible English is left in the views', () => {
  // Text given straight to the DOM instead of through t().
  const literal = /(?:text|title|placeholder|'aria-label'):\s*'[A-Za-z][a-z]+(?: [A-Za-z]+)+[.?!]?'/g;
  assert.deepEqual(code.match(literal) || [], []);
});

test('no other module of the interface has a text under the same name', async () => {
  const mine = Object.keys(await table('i18n/proposals.js'));
  const others = readdirSync(js, { recursive: true }).map(String).filter((f) => f.endsWith('.js') && !/(^|[\\/])test[\\/]|proposals\.js$/.test(f)).map(read).join('\n');
  assert.deepEqual(mine.filter((key) => new RegExp(`^\\s*${key}: \\[`, 'm').test(others)), []);
});
