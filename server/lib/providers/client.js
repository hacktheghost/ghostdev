'use strict';
// The only requests ghostdev itself makes to a provider: one tiny message when the user presses
// Test, and the balance. The key goes in a header and nowhere else; redirects are not followed
// (they would take it to another host), and what comes back is cut and cleaned before anybody
// sees it.
const TIMEOUT_MS = 30000;
const MAX_BODY = 256 * 1024;
const PROMPT = 'Reply with the single word OK.';

// The provider's own words, without anything that looks like a key, whole or masked.
function clean(text, key) {
  let out = String(text || '');
  if (key) out = out.split(key).join('[key]');
  return out.replace(/\S*\*{2,}\S*/g, '[key]').replace(/\b(sk|key|pk)-[A-Za-z0-9_-]{6,}/g, '[key]').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
}

async function bodyOf(res) {
  const chunks = [];
  let size = 0;
  if (res.body) for await (const chunk of res.body) { size += chunk.length; if (size > MAX_BODY) break; chunks.push(chunk); }
  const text = Buffer.concat(chunks).toString('utf8');
  try { return { json: JSON.parse(text), text }; } catch (e) { return { json: null, text }; }
}

// -> { ok, status, json, code, detail, ms }. code: badKey, noBalance, badModel, wrongUrl, rateLimit,
// denied, server, network, timeout
async function ask(url, { key, method = 'GET', body = null, headers = {}, timeout = TIMEOUT_MS, fetchImpl = fetch }) {
  const began = Date.now();
  const failed = (code, detail = '', status = null) => ({ ok: false, status, json: null, code, detail: clean(detail, key), ms: Date.now() - began });
  let res, read;
  try {
    res = await fetchImpl(url, {
      method, redirect: 'manual', signal: AbortSignal.timeout(timeout),
      headers: Object.assign({ Accept: 'application/json', 'User-Agent': 'ghostdev' }, key ? { Authorization: `Bearer ${key}` } : {}, body ? { 'Content-Type': 'application/json' } : {}, headers),
      body: body ? JSON.stringify(body) : undefined
    });
    read = await bodyOf(res);
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return failed('timeout');
    return failed('network', (e.cause && (e.cause.code || e.cause.message)) || e.message);
  }
  const said = read.json && (read.json.error ? read.json.error.message || read.json.error : read.json.message || read.json.msg);
  const detail = typeof said === 'string' ? said : '';
  if (res.status >= 300 && res.status < 400) return failed('wrongUrl', 'it answers with a redirect', res.status);
  if (res.ok && read.json) return { ok: true, status: res.status, json: read.json, code: null, detail: '', ms: Date.now() - began };
  if (res.ok) return failed('wrongUrl', 'it answers, but not as an API', res.status);
  const code = res.status === 401 ? 'badKey' : res.status === 402 || /insufficient.{0,20}(balance|credit|quota)/i.test(detail) ? 'noBalance' : res.status === 403 ? 'denied' : res.status === 429 ? 'rateLimit'
    : /model/i.test(detail) && [400, 404, 422].includes(res.status) ? 'badModel' : [404, 405].includes(res.status) ? 'wrongUrl' : res.status >= 500 ? 'server' : 'refused';
  return failed(code, detail, res.status);
}

const int = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

// Tokens as each API reports them: { hit, miss, out }.
function tokensOf(kind, usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  if (kind === 'anthropic') return { hit: int(u.cache_read_input_tokens), miss: int(u.input_tokens) + int(u.cache_creation_input_tokens), out: int(u.output_tokens) };
  const details = u.prompt_tokens_details || {};
  const hit = int(u.prompt_cache_hit_tokens !== undefined ? u.prompt_cache_hit_tokens : details.cached_tokens);
  return { hit, miss: Math.max(0, int(u.prompt_tokens) - hit), out: int(u.completion_tokens) };
}

// One short question. -> ask()'s answer with { text, tokens, model } when it went well.
async function testMessage({ kind, base, key, model, extra = {}, fetchImpl }) {
  const messages = [{ role: 'user', content: PROMPT }];
  const url = kind === 'anthropic' ? `${base}/v1/messages` : `${base}/chat/completions`;
  const res = await ask(url, {
    key, method: 'POST', body: Object.assign({ model, max_tokens: 256, messages }, extra),
    headers: kind === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}, fetchImpl
  });
  if (!res.ok) return res;
  const j = res.json;
  const text = kind === 'anthropic' ? (Array.isArray(j.content) ? j.content.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : null)
    : j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content || '') : null;
  if (text === null) return Object.assign(res, { ok: false, code: 'wrongUrl', json: null, detail: 'it answers, but not as this kind of API' });
  return { ok: true, status: res.status, code: null, detail: '', ms: res.ms, text: clean(text, key), tokens: tokensOf(kind, j.usage), model: typeof j.model === 'string' ? j.model.slice(0, 100) : model };
}

// ---- the balance --------------------------------------------------------------------

const money = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'object' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : null);

// What each provider's answer says, as [{ currency, total, granted, toppedUp }]; null when it
// cannot be read. A field that is missing stays null: nothing is worked out for it.
const READERS = {
  deepseek(j) {
    if (!Array.isArray(j.balance_infos)) return null;
    const list = j.balance_infos.filter((b) => b && typeof b === 'object').map((b) => ({ currency: typeof b.currency === 'string' ? b.currency.slice(0, 8) : null, total: money(b.total_balance), granted: money(b.granted_balance), toppedUp: money(b.topped_up_balance) })).filter((b) => b.total !== null);
    return list.length ? { list, usable: typeof j.is_available === 'boolean' ? j.is_available : null } : null;
  },
  moonshot(j) {
    const d = j.data || {};
    const total = money(d.available_balance);
    return total === null ? null : { list: [{ currency: 'USD', total, granted: money(d.voucher_balance), toppedUp: money(d.cash_balance) }], usable: total > 0 };
  },
  openrouter(j) {
    const d = j.data || {};
    const credits = money(d.total_credits), used = money(d.total_usage);
    return credits === null || used === null ? null : { list: [{ currency: 'USD', total: credits - used, granted: null, toppedUp: null }], usable: credits > used };
  }
};

// -> { ok, list, usable } or { ok: false, code, detail }
async function readBalance({ kind, url, key, fetchImpl }) {
  const res = await ask(url, { key, timeout: 15000, fetchImpl });
  if (!res.ok) return { ok: false, code: res.code, detail: res.detail };
  const read = READERS[kind] && READERS[kind](res.json);
  return read ? Object.assign({ ok: true }, read) : { ok: false, code: 'unreadable', detail: '' };
}

module.exports = { ask, clean, testMessage, readBalance, tokensOf, READERS };
