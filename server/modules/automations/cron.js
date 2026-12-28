'use strict';
/*
 * Five field cron expressions (minute hour day-of-month month day-of-week) in a time zone.
 *
 * As in Vixie cron: when both day fields are restricted (neither starts with "*") a day matches
 * either of them. Around clock changes a schedule with a fixed hour runs once: a wall time that
 * is skipped runs shifted by the jump (02:30 -> 03:30), a repeated one only the first time.
 * With an hour of "*" or "*\/n" it follows real time, so the repeated hour runs twice.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HORIZON_DAYS = 9 * 366; // 29 February can be eight years away

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, first: 1 },
  { name: 'day-of-week', min: 0, max: 7, names: WEEKDAYS, first: 0 }
];

// `code` and `params` let the UI translate; the message is the English fallback.
class CronError extends Error {
  constructor(message, code, params = {}) {
    super(message);
    this.code = code;
    this.params = params;
  }
}
const clip = (text) => String(text).slice(0, 40);

function parseValue(text, field) {
  const bad = (why, code, params) => new CronError(`${field.name}: ${why}`, code, Object.assign({ field: field.name, value: clip(text) }, params));
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n < field.min || n > field.max) {
      throw bad(`${text} is out of range ${field.min}-${field.max}`, 'cron.range', { min: field.min, max: field.max });
    }
    return n;
  }
  const at = field.names ? field.names.indexOf(text.toLowerCase()) : -1;
  if (at < 0) {
    throw bad(`"${text}" is not a ${field.names ? 'number or three letter name' : 'number'}`, field.names ? 'cron.name' : 'cron.number');
  }
  return at + field.first;
}

function parseField(text, field) {
  const values = new Set();
  for (const item of text.split(',')) {
    const bad = (why, code, params) => new CronError(`${field.name}: ${why}`, code, Object.assign({ field: field.name }, params));
    const m = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(item);
    if (!m) throw item ? bad(`cannot read "${item}"`, 'cron.syntax', { value: clip(item) }) : bad('empty list item', 'cron.emptyItem');
    const [, range, stepText] = m;
    let from = field.min, to = field.max;
    if (range !== '*') {
      const [a, b] = range.split('-');
      from = parseValue(a, field);
      to = b === undefined ? from : parseValue(b, field);
      if (b !== undefined && field.names === WEEKDAYS && b.toLowerCase() === 'sun' && from > 0) to = 7; // fri-sun
      if (from > to) throw bad(`range "${range}" runs backwards`, 'cron.backwards', { value: clip(range) });
      if (b === undefined && stepText !== undefined) {
        const example = clip(`${a}-${field.max}/${stepText}`);
        throw bad(`"${item}": a step needs a range, such as ${example}`, 'cron.stepNeedsRange', { value: clip(item), example });
      }
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1 || step > field.max) {
      throw bad(`step /${stepText} is out of range 1-${field.max}`, 'cron.step', { value: clip(stepText), min: 1, max: field.max });
    }
    for (let v = from; v <= to; v += step) values.add(field.names === WEEKDAYS && v === 7 ? 0 : v);
  }
  return [...values].sort((a, b) => a - b);
}

// Parsed expression, or a CronError that says what is wrong with it.
function parseCron(expression) {
  if (typeof expression !== 'string' || expression.length > 200) throw new CronError('a cron expression is required', 'cron.required');
  const text = expression.trim().split(/\s+/).filter(Boolean);
  if (text.length !== FIELDS.length) {
    throw new CronError(`expected 5 fields (minute hour day-of-month month day-of-week), got ${text.length}`, 'cron.fields', { count: text.length });
  }
  const [minutes, hours, days, months, weekdays] = text.map((t, i) => parseField(t, FIELDS[i]));
  const spec = {
    minutes, hours, days: new Set(days), months: new Set(months), weekdays: new Set(weekdays),
    anyHour: text[1].startsWith('*'),
    either: !text[2].startsWith('*') && !text[4].startsWith('*')
  };
  if (!spec.either && !months.some((m) => days[0] <= MONTH_DAYS[m - 1])) {
    throw new CronError(`never runs: no listed month has a day ${days[0]}`, 'cron.never', { day: days[0] });
  }
  return spec;
}

const formats = new Map(); // time zone -> DateTimeFormat (only valid names, so bounded)

const localZone = () => new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone || 'UTC';

// The formatter of an IANA time zone, or a CronError.
function zoneFormat(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) throw new CronError('tz must be a time zone name such as Europe/Madrid', 'tz.invalid');
  let format = formats.get(tz);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric'
      });
    } catch (e) { throw new CronError(`unknown time zone "${tz}"`, 'tz.unknown', { tz }); }
    if (formats.size < 500) formats.set(tz, format);
  }
  return format;
}

// Wall clock of `time` in the zone, as if it were UTC.
function wallClock(format, time) {
  const p = {};
  for (const { type, value } of format.formatToParts(time)) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}
const offsetAt = (format, time) => wallClock(format, time) - Math.floor(time / 1000) * 1000;

// The instants at which the zone's clock shows `wall` on a day with offsets `before` -> `after`.
function instants(format, wall, before, after, anyHour) {
  const found = [...new Set([wall - before, wall - after])].filter((t) => offsetAt(format, t) === wall - t).sort((a, b) => a - b);
  if (!found.length) return anyHour ? [] : [wall - before]; // skipped by the clock
  return anyHour ? found : [found[0]];
}

const dayMatches = (spec, date) => {
  if (!spec.months.has(date.getUTCMonth() + 1)) return false;
  const dom = spec.days.has(date.getUTCDate());
  const dow = spec.weekdays.has(date.getUTCDay());
  return spec.either ? dom || dow : dom && dow;
};

// The first run strictly after `after` (epoch ms), or null.
function nextRun(spec, after, tz) {
  const format = zoneFormat(tz || localZone());
  let day = Math.floor(wallClock(format, after) / DAY) * DAY - DAY;
  for (let i = 0; i < HORIZON_DAYS; i++, day += DAY) {
    if (!dayMatches(spec, new Date(day))) continue;
    const before = offsetAt(format, day - 36 * HOUR);
    const later = offsetAt(format, day + 60 * HOUR);
    let best = null;
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const wall = day + hour * HOUR + minute * MINUTE;
        const times = before === later ? [wall - before] : instants(format, wall, before, later, spec.anyHour);
        for (const t of times) if (t > after && (best === null || t < best)) best = t;
        if (before === later && best !== null) return best; // no clock change: already in order
      }
    }
    if (best !== null) return best;
  }
  return null;
}

module.exports = { parseCron, nextRun, zoneFormat, wallClock, localZone, CronError };
