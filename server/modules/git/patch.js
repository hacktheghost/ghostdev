'use strict';
// Builds the patch for one hunk, or for some of its lines, out of git's own diff. All text is
// latin1, so the files' bytes reach `git apply` unchanged whatever their encoding.
//
// `anchor` is the side the patch has to match: "old" when applying it forward (staging), "new"
// when applying it in reverse (unstaging). The other side is the result.

const PREFIX = { ctx: ' ', add: '+', del: '-' };
const onSide = (line, side) => line.t === 'ctx' || line.t === (side === 'old' ? 'del' : 'add');

// An unchosen change that exists on the anchor side stays as context; the others are dropped.
function selectLines(lines, chosen, anchor) {
  const anchored = anchor === 'old' ? 'del' : 'add';
  return lines.flatMap((line, i) => {
    if (line.t === 'ctx' || chosen.has(i)) return [line];
    return line.t === anchored ? [Object.assign({}, line, { t: 'ctx' })] : [];
  });
}

// Only the last line of a file may lack a newline. A partial selection can put lines after such a
// line on the result side, where it then has to get one.
function fixMissingNewlines(lines, anchor) {
  const result = anchor === 'old' ? 'new' : 'old';
  let last = -1;
  lines.forEach((line, i) => { if (onSide(line, result)) last = i; });
  return lines.flatMap((line, i) => {
    if (!line.noEol || !onSide(line, result) || i === last) return [line];
    if (line.t !== 'ctx') return [Object.assign({}, line, { noEol: false })];
    // Context that ends one side but not the other: split it into a removal and an addition.
    return [{ t: 'del', text: line.text, noEol: anchor === 'old' }, { t: 'add', text: line.text, noEol: anchor === 'new' }];
  });
}

// The file header. Mode and rename lines are dropped (those are staged with the whole file), and
// a partly selected creation or deletion becomes an ordinary edit, because the file remains.
function headerFor(section, partial, anchor) {
  const header = section.header.filter((l) => !/^(old mode|new mode|similarity index|dissimilarity index|rename |copy )/.test(l));
  const remains = partial && (anchor === 'old' ? section.deleted : section.added);
  if (!remains && !section.renamed) return header;
  const find = (mark) => header.find((l) => l.startsWith(mark) && !l.endsWith('/dev/null'));
  const plus = find('+++ ');
  // The path as git wrote it: possibly C-quoted, or followed by a tab.
  const after = plus ? plus.slice(4) : find('--- ').slice(4).replace(/^("?)a\//, '$1b/');
  const before = after.replace(/^("?)b\//, '$1a/');
  const bare = (token) => token.replace(/\t$/, '');
  return [`diff --git ${bare(before)} ${bare(after)}`, `--- ${before}`, `+++ ${after}`];
}

// `chosen` lists indexes into hunk.lines, or is null for the whole hunk. Returns the hunk's lines
// as they are to be applied against the `anchor` side, or null when no change is selected.
function selection(hunk, chosen, anchor) {
  const changes = hunk.lines.map((line, i) => (line.t === 'ctx' ? -1 : i)).filter((i) => i >= 0);
  const picked = new Set(chosen ? chosen.filter((i) => changes.includes(i)) : changes);
  if (!picked.size) return null;
  return { partial: picked.size < changes.length, lines: fixMissingNewlines(selectLines(hunk.lines, picked, anchor), anchor) };
}

function buildPatch(section, hunk, chosen, anchor) {
  const selected = selection(hunk, chosen, anchor);
  if (!selected) return null;
  const { lines, partial } = selected;
  const count = (side) => lines.filter((line) => onSide(line, side)).length;

  // git apply locates a hunk by the start line of the side it writes, so that number has to be
  // right even though the hunks before this one are not being applied.
  const start = anchor === 'old' ? hunk.oldStart : hunk.newStart;
  const own = count(anchor), other = count(anchor === 'old' ? 'new' : 'old');
  // An empty side names the line before the change instead of the first line of it.
  const otherStart = start + (own === 0 ? 1 : 0) - (other === 0 ? 1 : 0);
  const [oldStart, newStart] = anchor === 'old' ? [start, otherStart] : [otherStart, start];

  const header = headerFor(section, partial, anchor);
  const body = lines.map((l) => `${PREFIX[l.t]}${l.text}\n${l.noEol ? '\\ No newline at end of file\n' : ''}`);
  return `${header.join('\n')}\n@@ -${oldStart},${count('old')} +${newStart},${count('new')} @@\n${body.join('')}`;
}

// Undoes a hunk in the work tree file's own bytes: writing through `git apply` would convert the
// whole file (autocrlf, eol attributes) and change lines outside the hunk. `lines` is a selection
// anchored on "new": ctx and add are what the file holds now, ctx and del what it is to hold.
// `converted` says that git stores something else than the file's bytes. Returns the new content,
// or null when the file does not hold those lines at that place.
function revertHunk(content, hunk, lines, converted) {
  let from = 0;
  for (let skip = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1; skip > 0; skip--) {
    from = content.indexOf(10, from) + 1;
    if (!from) return null;
  }
  // Restored lines follow the ending most lines of the hunk show: CRLF where git says LF, or LF.
  let to = from, shown = 0, crlfLead = 0;
  const result = []; // lines that stay, as the file has them, and lines to restore, as git does
  for (const line of lines) {
    if (line.t === 'del') { result.push(line); continue; }
    const end = content.indexOf(10, to);
    const body = content.toString('latin1', to, end < 0 ? content.length : end);
    const stripped = body === `${line.text}\r`; // CRLF in the file, LF for git
    if (to >= content.length || (body !== line.text && !stripped) || (end < 0) !== !!line.noEol) return null;
    const next = end < 0 ? content.length : end + 1;
    if (line.t === 'ctx') result.push(content.toString('latin1', to, next));
    if (end >= 0) { shown++; crlfLead += stripped ? 1 : line.text.endsWith('\r') ? 0 : -1; }
    to = next;
  }
  let crlf = crlfLead > 0;
  // When no line of the hunk shows one, the neighbours tell for a converted file. (In any other
  // a CR is content, and git's lines already carry it.)
  if (!shown) {
    const end = content.indexOf(10, from);
    crlf = converted && ((from > 1 && content[from - 2] === 13) || (end > 0 && content[end - 1] === 13));
  }
  const restored = (l) => l.text + (l.noEol ? '' : crlf && !l.text.endsWith('\r') ? '\r\n' : '\n');
  const middle = result.map((r) => (typeof r === 'string' ? r : restored(r))).join('');
  return Buffer.concat([content.subarray(0, from), Buffer.from(middle, 'latin1'), content.subarray(to)]);
}

module.exports = { buildPatch, selection, revertHunk };
