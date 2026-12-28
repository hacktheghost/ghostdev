import { lang, t } from '../i18n/index.js';

const unitsOf = (s) => (s < 60 ? [s, 'second'] : s < 3600 ? [s / 60, 'minute'] : s < 86400 ? [s / 3600, 'hour'] : [s / 86400, 'day']);

export function duration(ms) {
  const [n, unit] = unitsOf(Math.max(0, Math.round(ms / 1000)));
  return new Intl.NumberFormat(lang(), { style: 'unit', unit, unitDisplay: 'narrow', maximumFractionDigits: 0 }).format(Math.floor(n));
}

// "2h 10m", used for usage-limit resets where one unit is too coarse.
export function span(ms) {
  const total = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(total / 1440);
  const hrs = Math.floor((total % 1440) / 60);
  const min = total % 60;
  const fmt = (n, unit) => new Intl.NumberFormat(lang(), { style: 'unit', unit, unitDisplay: 'narrow' }).format(n);
  if (d) return hrs ? fmt(d, 'day') + ' ' + fmt(hrs, 'hour') : fmt(d, 'day');
  if (hrs) return min ? fmt(hrs, 'hour') + ' ' + fmt(min, 'minute') : fmt(hrs, 'hour');
  return fmt(min, 'minute');
}

export function ago(ms) {
  const s = Math.round((ms - Date.now()) / 1000);
  const abs = Math.abs(s);
  if (abs < 5) return t('justNow');
  const [n, unit] = abs < 60 ? [s, 'second'] : abs < 3600 ? [s / 60, 'minute'] : abs < 86400 ? [s / 3600, 'hour'] : abs < 2592000 ? [s / 86400, 'day'] : abs < 31536000 ? [s / 2592000, 'month'] : [s / 31536000, 'year'];
  // 'narrow' reads "-3 min" in French; months and years are spelled out ('m' is ambiguous).
  const style = unit === 'month' || unit === 'year' ? 'long' : 'short';
  return new Intl.RelativeTimeFormat(lang(), { numeric: 'always', style }).format(Math.round(n), unit);
}

export function clock(ms) {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(lang(), sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function bytes(n) {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + units[i];
}

// Server times arrive as epoch seconds, epoch milliseconds or ISO strings.
export function toMs(value) {
  if (typeof value === 'string') return Date.parse(value) || 0;
  if (!value) return 0;
  return value < 1e12 ? value * 1000 : value;
}

export function shortPath(path, max = 4) {
  if (!path) return '';
  const home = path.replace(/^\/(?:home\/[^/]+|root)(?=\/|$)/, '~');
  const parts = home.split('/');
  return parts.length > max ? '…/' + parts.slice(1 - max).join('/') : home;
}

export const compact = (n) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

// Accent- and case-insensitive text for filtering: "busqueda" finds "búsqueda".
export const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
