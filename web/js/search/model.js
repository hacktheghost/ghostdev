// Rules of the project search panel, without DOM: what a result row shows, which matches a
// replacement will touch, and what to send to the server for it.

// Selection of what to replace: whole files left out, and single matches (by their index among
// the file's matches) left out.
export const createSelection = () => ({ files: new Set(), matches: new Map() });

export const fileOff = (selection, path) => selection.files.has(path);
export const matchOff = (selection, path, index) => selection.files.has(path) || !!selection.matches.get(path)?.has(index);

export function toggleFile(selection, path) {
  if (!selection.files.delete(path)) selection.files.add(path);
}

export function toggleMatch(selection, path, index) {
  const set = selection.matches.get(path) || new Set();
  if (!set.delete(index)) set.add(index);
  if (set.size) selection.matches.set(path, set);
  else selection.matches.delete(path);
}

// New results for the same search: what was left out stays so only in files that did not change,
// since the indexes of a file's matches mean nothing once its content is another.
export function keepUnchanged(selection, before, after) {
  const revs = new Map(after.map((file) => [file.path, file.rev]));
  for (const file of before) {
    if (revs.get(file.path) === file.rev) continue;
    selection.files.delete(file.path);
    selection.matches.delete(file.path);
  }
}

// Matches of one file that will be replaced. Matches the server counted but did not list
// (file.count > file.matches.length) cannot be left out one by one, so they count as chosen.
export function chosenIn(selection, file) {
  if (selection.files.has(file.path)) return 0;
  return file.count - (selection.matches.get(file.path)?.size || 0);
}

// { files, matches } that a replacement would touch.
export function chosen(selection, files) {
  let count = 0;
  let matches = 0;
  for (const file of files) {
    const n = chosenIn(selection, file);
    if (!n) continue;
    count += 1;
    matches += n;
  }
  return { files: count, matches };
}

// The `files` of a POST /git/replace.
export function replaceTargets(selection, files) {
  return files.filter((file) => chosenIn(selection, file) > 0).map((file) => {
    const except = [...(selection.matches.get(file.path) || [])].sort((a, b) => a - b);
    return { path: file.path, rev: file.rev, ...(except.length ? { except } : {}) };
  });
}

const LEAD = 24; // characters shown before a match

// The pieces of a result line: text before the match, the match, what replaces it (when a
// replacement is being previewed) and the text after it.
export function segments(match, previewing) {
  const end = match.at + match.len;
  // The panel is narrow: indentation is dropped and a long lead is cut, so the match is in sight.
  const lead = match.text.slice(0, match.at).trimStart();
  const cut = lead.length > LEAD;
  return {
    before: cut ? lead.slice(-LEAD) : lead,
    hit: match.text.slice(match.at, end),
    to: previewing && typeof match.to === 'string' ? match.to : null,
    after: match.text.slice(end),
    // The server cut a long line: say so at the cut ends.
    cutStart: cut || match.col - 1 > match.at,
  };
}

// Whether two requests would give the same answer.
export const sameQuery = (a, b) => !!a && !!b && ['query', 'regex', 'matchCase', 'word', 'include', 'replace'].every((key) => a[key] === b[key]);

// The body of POST /git/search for what the fields hold; null when there is nothing to search.
export function requestOf({ query, regex, matchCase, word, include, replace, replacing }) {
  if (!query) return null;
  const body = { query, regex: !!regex, matchCase: !!matchCase, word: !!word };
  if (include && include.trim()) body.include = include.trim();
  if (replacing) body.replace = replace || '';
  return body;
}

export const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '');
export const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
