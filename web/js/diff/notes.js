// Review notes: re-finding the lines a note was written on, and turning notes into the plain
// text message typed into an agent. Pure; unit-tested.

// The message is typed into a terminal: a carriage return would submit it early and other
// control characters act as keystrokes, so only newlines survive.
export function sanitize(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
}

const QUOTE_LINES = 4;
const QUOTE_WIDTH = 120;
const SIGN = { add: '+', del: '-', ctx: ' ' };

export function lineRange(note) {
  return note.start === note.end ? String(note.start) : note.start + '-' + note.end;
}

// `path:12`, `path:12-14`; removed lines are numbered as in the old file and say so.
export function location(note, labels) {
  let out = note.path + ':' + lineRange(note);
  if (note.side === 'old') out += ' (' + labels.removed + ')';
  if (note.commit) out += ' (' + labels.commit.replace('{sha}', note.commit.slice(0, 7)) + ')';
  return out;
}

function quote(note) {
  const lines = note.lines || [];
  const shown = lines.slice(0, QUOTE_LINES).map((l) => {
    const text = sanitize(l.text).replace(/\n/g, ' ').trimEnd();
    return '> ' + SIGN[l.t] + (text.length > QUOTE_WIDTH ? text.slice(0, QUOTE_WIDTH) + '…' : text);
  });
  if (lines.length > QUOTE_LINES) shown.push('> …');
  return shown;
}

export function sortNotes(notes) {
  return [...notes].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.created - b.created);
}

export function formatNotes(notes, labels) {
  const blocks = sortNotes(notes).map((note) => [
    location(note, labels),
    ...quote(note),
    sanitize(note.text).trim(),
  ].join('\n'));
  // No newline at the end: in a terminal that does not take it as a paste, it would submit.
  return labels.intro + '\n\n' + blocks.join('\n\n');
}

const trimEnd = (text) => text.replace(/\s+$/, '');

// Where a note's lines are now: where they were ('ok'), elsewhere ('moved'), rewritten
// ('outdated') or not part of what is shown ('away').
export function anchorNote(note, lines) {
  const key = note.side === 'old' ? 'old' : 'new';
  const byNumber = new Map();
  for (const line of lines) {
    if (line[key] !== null && line[key] !== undefined && (note.side === 'old' ? line.t !== 'add' : line.t !== 'del')) byNumber.set(line[key], line);
  }
  const quoted = (note.lines || []).filter((l) => (note.side === 'old' ? l.t !== 'add' : l.t !== 'del'));
  if (!quoted.length) return { start: note.start, end: note.end, state: byNumber.has(note.end) ? 'ok' : 'away' };
  const matchesAt = (first) => quoted.every((q, k) => {
    const line = byNumber.get(first + k);
    return line && trimEnd(line.text) === trimEnd(q.text);
  });
  const offset = note.end - note.start;
  if (matchesAt(note.start)) return { start: note.start, end: note.start + offset, state: 'ok' };
  const numbers = [...byNumber.keys()].sort((a, b) => Math.abs(a - note.start) - Math.abs(b - note.start));
  for (const n of numbers) {
    if (matchesAt(n)) return { start: n, end: n + offset, state: 'moved' };
  }
  const covered = quoted.some((_, k) => byNumber.has(note.start + k));
  return { start: note.start, end: note.end, state: covered ? 'outdated' : 'away' };
}
