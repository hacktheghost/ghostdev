'use strict';
// Test support (no tests here): what a test may assume about the machine, and the reasons for
// the tests that are skipped where an assumption does not hold. A skip is written
// `{ skip: needsTmux }` or `{ skip: posixOnly('why') }`: false where the test runs, else the reason.
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');

const WIN = process.platform === 'win32';

// Which terminal backend the server harness boots servers on: tmux, or the Rust session host
// (desktop/host). Windows has no tmux, so there it is always the host; GHOSTDEV_TEST_TERMINAL=host
// asks for it elsewhere, to find on Linux the tests that only pass on tmux.
const HOST_BACKEND = WIN || process.env.GHOSTDEV_TEST_TERMINAL === 'host';

// For a test that drives the tmux server itself (kills it, lists it, reads its options) or
// asserts something only the tmux backend does.
const needsTmux = HOST_BACKEND && 'tests the tmux backend itself; this run is on the session host (always so on Windows, which has no tmux)';

// For a test that starts a tmux server of its own, whatever backend the harness uses.
const noTmux = WIN && 'starts a tmux server of its own, and Windows has no tmux';

// For a test of behaviour Windows does not have. `what` names it.
const posixOnly = (what) => WIN && `POSIX only: ${what}`;

// For a test that needs the ports a process listens on. lib/inspector.js reads them from /proc and
// answers 501 `preview.unsupported` on Windows (test/inspector.test.js): the preview is off there.
const needsPortScan = WIN && 'the preview needs the ports of a process, which the server cannot list on Windows yet (501 preview.unsupported)';

// Permission bits. NTFS has none (stat answers 0o666, or 0o444 for a read-only file, whatever
// was asked for): what keeps a file private there is the access list of its folder, see
// docs/qa/windows-server-tests.md. Asserted wherever the bits exist.
function assertMode(path, expected, message) {
  if (WIN) return;
  assert.strictEqual(fs.statSync(path).mode & 0o777, expected, message);
}

// Whether this user may create symbolic links. Always on POSIX; on Windows only with developer
// mode or as an administrator (the CI runner is one).
let symlinkAnswer = null;
function canSymlink() {
  if (!WIN) return true;
  if (symlinkAnswer === null) {
    const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdlink-'));
    try { fs.symlinkSync('nowhere', P.join(dir, 'link')); symlinkAnswer = true; } catch (e) { symlinkAnswer = false; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return symlinkAnswer;
}
// For a test that makes symbolic links: skipped where the user is not allowed to.
const needsSymlinks = () => !canSymlink() && 'creates symbolic links, which this Windows user may not (no developer mode, not elevated)';

// Whether a file can have this name here. Windows refuses < > : " | ? * \\ and control characters.
const legalName = (name) => !WIN || !/[<>:"|?*\\\x00-\x1f]/.test(name);

// For { todo }: a test of something that is known not to work on Windows yet. It still runs
// there and its result is printed, without failing the run; `reason` says what is open.
const openOnWindows = (reason) => (WIN ? `open on Windows: ${reason}` : false);

// The name a program has in a process listing: `node` is node.exe on Windows.
const exe = (name) => (WIN ? `${name}.exe` : name);

// A path the way git prints it: with "/" on Windows too.
const gitPath = (path) => (WIN ? path.replace(/\\/g, '/') : path);

// Removing a folder a process has just left: Windows refuses (EBUSY, EPERM, ENOTEMPTY) for as
// long as a handle is open in it, so it is tried again there for up to 15 seconds. Always await
// it: the handle may be one of this very process, which closes it only when its event loop runs.
// (rmSync's own maxRetries blocks that loop, and does not retry EBUSY of a folder at all.)
async function rmTree(dir) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try { return fs.rmSync(dir, { recursive: true, force: true, maxRetries: WIN ? 0 : 3 }); }
    catch (e) {
      if (!WIN || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code) || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

module.exports = { WIN, HOST_BACKEND, needsTmux, noTmux, posixOnly, needsPortScan, assertMode, canSymlink, needsSymlinks, legalName, gitPath, exe, openOnWindows, rmTree };
