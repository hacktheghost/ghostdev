'use strict';
// A program that asks for bracketed paste and prints what arrives, for the terminal contract
// suite: "paste <json>" for each paste, "typed <json>" for anything else.
// With --styled it prints a line with dim, inverse and plain words and waits; with --child it
// starts a child process, prints "child <pid>" and waits.
// `node --test` also loads this file, so without one of these it does nothing.
if (process.argv[2] === '--probe' && process.stdin.isTTY) {
  const OPEN = '\x1b[200~', CLOSE = '\x1b[201~';
  let buffer = '';
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const from = buffer.indexOf(OPEN);
      if (from < 0) break;
      const to = buffer.indexOf(CLOSE, from);
      if (to < 0) return; // the rest of the paste is still to come
      if (from > 0) console.log(`typed ${JSON.stringify(buffer.slice(0, from))}`);
      console.log(`paste ${JSON.stringify(buffer.slice(from + OPEN.length, to).replace(/\r/g, '\n'))}`);
      buffer = buffer.slice(to + CLOSE.length);
    }
    if (buffer && !OPEN.startsWith(buffer.slice(-OPEN.length)) && !buffer.includes('\x1b')) {
      console.log(`typed ${JSON.stringify(buffer)}`);
      buffer = '';
    }
  });
  process.stdout.write('\x1b[?2004hprobe ready\n');
  setTimeout(() => process.exit(0), 60000);
}
if (process.argv[2] === '--styled') {
  console.log('\x1b[2mdim\x1b[0m \x1b[7minv\x1b[0m plain');
  setTimeout(() => {}, 60000);
}
if (process.argv[2] === '--child') {
  const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  console.log(`child ${child.pid}`);
  setTimeout(() => {}, 60000);
}
