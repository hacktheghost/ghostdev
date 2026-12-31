'use strict';
// Files handed to agents, the parts without a server: names, kinds, what was asked for, and how
// a path is put into a prompt.
const test = require('node:test');
const assert = require('node:assert');
const { typeOf, parseAccept, accepts, cleanSegment, cleanPath } = require('../modules/files-drop/accept');
const { promptPath, quotePath, quotingOf } = require('../lib/agent-traits');
const { settingsOf } = require('../modules/files-drop');
const { createGone } = require('../modules/files-drop/gone');

test('a name keeps what the user called it, and loses what could do something', () => {
  const linux = (name) => cleanSegment(name, { platform: 'linux' }), win = (name) => cleanSegment(name, { platform: 'win32' });
  assert.strictEqual(linux('Informe año (1).pdf'), 'Informe año (1).pdf');
  assert.strictEqual(linux('a\nrm -rf ~\r.txt'), 'a_rm -rf ~_.txt', 'no Enter inside a name');
  assert.strictEqual(linux('invoice\u202Efdp.exe'), 'invoice_fdp.exe', 'no text that turns around');
  assert.strictEqual(linux('..\\..\\x'), '.._.._x');
  assert.strictEqual(linux('con.txt'), 'con.txt');
  for (const [given, kept] of [['con.txt', '_con.txt'], ['NUL', '_NUL'], ['Com1.log', '_Com1.log'], ['a:b?.txt', 'a_b_.txt'], ['name. . ', 'name'], ['...', 'file']]) assert.strictEqual(win(given), kept);
  const long = linux('ñ'.repeat(300) + '.csv');
  assert.ok(Buffer.byteLength(long) <= 180 && long.endsWith('.csv'));
  assert.throws(() => linux(' .. '), /invalid name/);
});

test('a path is cleaned part by part; a way up or an absolute one is refused', () => {
  assert.deepStrictEqual(cleanPath('photos/2026/a.png'), ['photos', '2026', 'a.png']);
  for (const bad of ['../a', 'a/../b', '/etc/passwd', 'a//b', './a', 'a/', '', null, 7, 'a\0b', 'x/'.repeat(40) + 'y', 'a'.repeat(1100)]) assert.strictEqual(cleanPath(bad), null, String(bad).slice(0, 20));
});

test('what a file is comes from its bytes first', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  assert.strictEqual(typeOf('report.pdf', png), 'image/png');
  assert.strictEqual(typeOf('photo.png', Buffer.from('#!/bin/sh\n')), 'text/plain');
  assert.strictEqual(typeOf('a.pdf', Buffer.from('%PDF-1.7')), 'application/pdf');
  assert.strictEqual(typeOf('a.csv', Buffer.from('a,b\n')), 'text/csv');
  assert.strictEqual(typeOf('README', Buffer.from('héllo')), 'text/plain');
  assert.strictEqual(typeOf('data', Buffer.from([1, 0, 2])), 'application/octet-stream');
  assert.strictEqual(typeOf('tool', Buffer.from('\x7fELF\x02\x01', 'latin1')), 'application/x-executable');
  assert.strictEqual(typeOf('empty.png', Buffer.alloc(0)), 'image/png');
});

test('--accept: extensions, types, families; anything else is refused', () => {
  assert.deepStrictEqual(parseAccept('.csv, image/*,application/pdf,.csv'), ['.csv', 'image/*', 'application/pdf']);
  assert.deepStrictEqual(parseAccept('csv'), ['.csv']);
  for (const any of [undefined, '', '*', '*/*', '.csv,*']) assert.deepStrictEqual(parseAccept(any), []);
  for (const bad of ['<b>', 'image/', '../x', 'a b', Array(30).fill(0).map((_, i) => `.x${i}`).join()]) assert.strictEqual(parseAccept(bad), null, bad);
  const list = parseAccept('.csv,image/*,application/pdf');
  assert.ok(accepts(list, { name: 'A.CSV', type: 'text/plain' }));
  assert.ok(accepts(list, { name: 'x', type: 'image/webp' }));
  assert.ok(!accepts(list, { name: 'x.png', type: 'text/plain' }));
  assert.ok(accepts([], { name: 'x', type: 'application/octet-stream' }));
});

test('a path in a prompt: as the agent takes it', () => {
  const file = { path: '/w/.ghostdev/inbox/a.csv' };
  assert.strictEqual(promptPath('mention', file, 'linux'), '@/w/.ghostdev/inbox/a.csv');
  assert.strictEqual(promptPath('mention', { path: '/w/a.png', image: true }, 'linux'), '/w/a.png');
  assert.strictEqual(promptPath('mention', { path: '/w/my file.csv' }, 'linux'), "'/w/my file.csv'");
  assert.strictEqual(promptPath(null, file, 'linux'), '/w/.ghostdev/inbox/a.csv');
  assert.strictEqual(quotePath("/w/it's $(id).txt", 'linux'), `'/w/it'\\''s $(id).txt'`);
  assert.strictEqual(quotePath('C:\\Users\\a b\\x.txt', 'win32'), '"C:\\Users\\a b\\x.txt"');
  assert.strictEqual(promptPath('mention', { path: 'C:\\w\\x.txt' }, 'win32'), '@C:\\w\\x.txt');
});

test('a path typed at a shell: in the quotes that shell knows', () => {
  const at = (shell, path, platform = 'win32') => promptPath(null, { path, shell }, platform);
  const plain = 'C:\\w\\x.txt', apostrophe = "C:\\w\\it's.txt";
  // Never bare on Windows: Git Bash reads a bare backslash as an escape.
  for (const shell of ['powershell', 'cmd', 'gitbash', null]) {
    assert.strictEqual(at(shell, plain), '"C:\\w\\x.txt"');
    assert.strictEqual(at(shell, apostrophe), '"C:\\w\\it\'s.txt"');
  }
  const special = ['C:\\w\\$HOME.txt', 'C:\\w\\a`b.txt', 'C:\\w\\a!b.txt', '\\\\nas\\w\\x.txt'];
  for (const path of special) {
    assert.strictEqual(at('cmd', path), `"${path}"`, 'cmd.exe takes a single quote for a letter');
    assert.strictEqual(at('gitbash', path), `'${path}'`);
    assert.strictEqual(at(null, path), `'${path}'`);
  }
  assert.strictEqual(at('powershell', special[0]), `'${special[0]}'`);
  assert.strictEqual(at('powershell', special[1]), `'${special[1]}'`);
  assert.strictEqual(at('powershell', special[2]), `"${special[2]}"`);
  assert.strictEqual(at('powershell', special[3]), `"${special[3]}"`);
  // Both at once: a single quote inside single quotes.
  assert.strictEqual(at('powershell', "C:\\it's $x.txt"), "'C:\\it''s $x.txt'");
  assert.strictEqual(at('powershell', 'C:\\it\u2019s $x.txt'), "'C:\\it\u2019\u2019s $x.txt'", 'a curly quote is a quote there');
  assert.strictEqual(at('powershell', 'C:\\a\u201d;calc.txt'), "'C:\\a\u201d;calc.txt'");
  assert.strictEqual(at('gitbash', "C:\\it's $x.txt"), "'C:\\it'\\''s $x.txt'");
  assert.strictEqual(at('cmd', "C:\\it's $x.txt"), '"C:\\it\'s $x.txt"');
  assert.strictEqual(at('posix', '/w/x.txt', 'linux'), '/w/x.txt');
  assert.strictEqual(at('posix', "/w/it's $x.txt", 'linux'), "'/w/it'\\''s $x.txt'");
  assert.strictEqual(at('powershell', "/w/it's.txt", 'linux'), "'/w/it''s.txt'");
  assert.strictEqual(at('powershell', '/w/a,b.txt', 'linux'), "'/w/a,b.txt'");
});

test('which shell reads it is told from the program in front of the terminal', () => {
  const kinds = (platform, ...names) => names.map((name) => quotingOf(name, platform));
  assert.deepStrictEqual(kinds('win32', 'cmd.exe', 'C:\\Windows\\System32\\CMD.EXE', 'pwsh.exe', 'powershell.exe', 'bash.exe', 'sh.exe', 'node.exe', '', undefined),
    ['cmd', 'cmd', 'powershell', 'powershell', 'gitbash', 'gitbash', null, null, null]);
  assert.deepStrictEqual(kinds('linux', 'bash', 'zsh', 'pwsh', 'vim', undefined), ['posix', 'posix', 'powershell', 'posix', 'posix']);
});

test('limits: from the environment, never above the largest upload', () => {
  const base = settingsOf({ maxUpload: 2048 * 1048576, env: {} });
  assert.deepStrictEqual([base.file, base.total, base.files, base.pending], [1024 * 1048576, 4096 * 1048576, 1000, 5]);
  const own = settingsOf({ maxUpload: 10 << 20, env: { GHOSTDEV_DROP_MAX_MB: '50', GHOSTDEV_DROP_MAX_FILES: '3', GHOSTDEV_DROP_KEEP_DAYS: '0', GHOSTDEV_DROP_TOTAL_MB: 'x' } });
  assert.deepStrictEqual([own.file, own.total, own.files, own.keepMs], [10 << 20, 4096 * 1048576, 3, 0]);
});

test('a session that ended takes its requests along, though nothing is announced after it left', async () => {
  let live = ['a', 'b'], waiting = [{ session: 'a' }, { session: 'b' }], failing = false;
  const gone = createGone({
    sessions: async () => { if (failing) throw new Error('no host'); return live; },
    pending: () => waiting, ended: (match) => { waiting = waiting.filter((r) => !match(r)); }, goneMs: 40
  });
  const left = () => waiting.map((r) => r.session);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  await gone.look();
  live = ['b'];
  await gone.look(); // the only announcement
  assert.deepStrictEqual(left(), ['a', 'b'], 'it may be starting again');
  for (let i = 0; i < 100 && waiting.length > 1; i++) await pause(20);
  assert.deepStrictEqual(left(), ['b']);
  // A list that cannot be read is not an empty one.
  failing = true;
  await gone.look();
  await pause(120);
  await gone.look();
  assert.deepStrictEqual(left(), ['b']);
  gone.stop();
});

// What a program gets from a line typed at cmd.exe. First the variables: a "%", a name up to the
// next "%", replaced when it is set, else the "%" stays and it goes on behind it. Then quotes and
// "^", which outside quotes makes the next character plain. Last the program's own reading of
// quotes and of backslashes before them (Microsoft's C runtime).
function throughCmd(line, env) {
  let first = '';
  for (let i = 0; i < line.length; i++) {
    const end = line[i] === '%' ? line.indexOf('%', i + 1) : -1;
    const name = end > 0 ? line.slice(i + 1, end).split(':')[0].toUpperCase() : '';
    if (name && name in env) { first += env[name]; i = end; } else first += line[i];
  }
  let second = '', quoted = false;
  for (let i = 0; i < first.length; i++) {
    if (first[i] === '"') quoted = !quoted;
    if (first[i] === '^' && !quoted) second += first[++i];
    else {
      assert.ok(quoted || !/[&|<>()]/.test(first[i]), `cmd.exe would act on ${first[i]} in ${line}`);
      second += first[i];
    }
  }
  const args = [''];
  quoted = false;
  for (const m of second.matchAll(/(\\*)"|\s|[^\s"]/g)) {
    if (m[1] !== undefined) {
      args[args.length - 1] += '\\'.repeat(m[1].length >> 1) + (m[1].length % 2 ? '"' : '');
      if (m[1].length % 2 === 0) quoted = !quoted;
    } else if (/\s/.test(m[0]) && !quoted) args.push('');
    else args[args.length - 1] += m[0];
  }
  return args;
}

test('a path with %NAME% reaches a program behind cmd.exe as it is', () => {
  const env = { USERNAME: 'dan & calc', PATH: 'C:\\bin', A: 'a', ' A': 'sa', 'B C': 'bc', '\\AB': 'x', 1: 'one' };
  const at = (path) => promptPath(null, { path, shell: 'cmd' }, 'win32');
  assert.notDeepStrictEqual(throughCmd('"C:\\w\\%USERNAME%.txt"', env), ['C:\\w\\%USERNAME%.txt'], 'the model does replace');
  assert.strictEqual(at('C:\\w\\%USERNAME%.txt'), '"C:\\w\\%"^U"SERNAME%.txt"');
  for (const path of ['C:\\w\\100%.txt', 'C:\\w\\a %b.txt']) assert.strictEqual(at(path), `"${path}"`, 'one sign alone is nothing');
  for (const path of ['C:\\w\\%USERNAME%.txt', 'C:\\w s\\%username% %A%\\%PATH%', 'C:\\%A%A%A%.txt', '%A%', 'C:\\w\\% A%.txt', 'C:\\w\\%B C%.txt', 'C:\\w\\%\\AB%\\x', 'C:\\w\\%%A%%.txt',
    'C:\\w\\%&calc%.txt', 'C:\\w\\%^A%^.txt', 'C:\\w\\%1%.txt', 'C:\\w\\%\u{1f600}%A%.txt', '\\\\nas\\%A%\\x.txt', 'C:\\w\\%,;=A%.txt']) {
    assert.deepStrictEqual(throughCmd(at(path), env), [path], at(path));
  }
  assert.ok(at('C:\\%\u{1f600}%').includes('^\u{1f600}"'), 'a character of two units is not cut in two');
  // Elsewhere "%" is plain text.
  for (const shell of ['powershell', 'gitbash', null]) assert.strictEqual(promptPath(null, { path: 'C:\\%A%.txt', shell }, 'win32'), '"C:\\%A%.txt"');
});
