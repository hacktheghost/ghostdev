// Model providers without DOM or strings: what a form sends, what a table shows, the chart.
// Runs under node (test/providers-model.test.js).

/** "$0.0021", "$12.34", "¥110.00": more digits only where cents would say nothing. */
export function money(n, lang = 'en', currency = 'USD') {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  const small = n !== 0 && Math.abs(n) < 0.01;
  const options = small ? { minimumSignificantDigits: 1, maximumSignificantDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  try { return new Intl.NumberFormat(lang, { style: 'currency', currency, currencyDisplay: 'narrowSymbol', ...options }).format(n); }
  catch (e) { return `${new Intl.NumberFormat(lang, options).format(n)} ${currency}`; }
}

/** The state of a card: the first thing that stops somebody from using it. */
export function stateOf(p) {
  if (!p.enabled) return 'off';
  if (p.needsKey && !p.key) return 'noKey';
  if (!p.drivers.some((d) => d.installed)) return 'noCli';
  // The last test failed, and the key was not changed since.
  if (p.lastTest && !p.lastTest.ok && !(p.key?.savedAt > p.lastTest.at)) return 'failed';
  return p.budget.state;
}
export const TONES = { ok: 'ok', none: 'ok', warn: 'warn', reached: 'warn', noKey: 'warn', noCli: 'warn', failed: 'warn', off: '' };

const number = (text) => { const s = String(text ?? '').trim().replace(',', '.'); return s === '' ? null : Number(s); };
export const amount = number;

/** One row of the table of models, as the server takes it; `before` keeps what the row has no field for. */
export function modelOf(row, before = {}) {
  const price = { in: number(row.in), cached: number(row.cached), out: number(row.out) };
  return { ...before, id: row.id.trim(), name: before.id === row.id.trim() ? before.name : row.id.trim(), context: number(row.context), vision: row.vision === '' ? null : row.vision === 'yes', price: price.in === null && price.out === null ? null : price };
}
export const modelsFromText = (text) => String(text).split('\n').map((l) => l.trim()).filter(Boolean).map((id) => ({ id }));

/** The bars of the chart: heights from 0 to 100 against a round top, and that top. */
export function bars(days) {
  const max = Math.max(0, ...days.map((d) => d.usd));
  const top = niceTop(max);
  return { top, bars: days.map((d) => ({ ...d, height: top ? (d.usd / top) * 100 : 0 })) };
}
export function niceTop(max) {
  if (!(max > 0)) return 0;
  const unit = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map((n) => n * unit).find((n) => n >= max * (1 - 1e-9));
}
