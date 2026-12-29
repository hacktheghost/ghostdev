'use strict';
// Test support (no tests here): what a test may assume about the machine, and the reasons for
// the tests that are skipped where an assumption does not hold. A skip is written
// `{ skip: needsTmux }` or `{ skip: posixOnly('why') }`: false where the test runs, else the reason.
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

module.exports = { WIN, HOST_BACKEND, needsTmux, noTmux, posixOnly };
