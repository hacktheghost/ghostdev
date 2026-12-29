# Intermittent tests under load

Investigation, root-cause fixes, and loaded verification runs for tests that failed intermittently on a busy machine, conducted on 2026-12-28/29 on a 20-core Linux host (`node --test`). Helper scripts and logs were kept outside the repository in `/tmp/flaky-repro-lorgaycs/`.

## Summary

| Test file | Test name | Scope | Before (loaded) | After (loaded) | Fix |
|---|---|---|---|---|---|
| `server/test/git-vanish.test.js` | `a work tree removed in the middle of a request says so` | Product (`server/modules/git/repo.js`) | 5/140 fail (2/40 + 3/100, conc=12) | 0/100 fail (conc=12 + 20 CPU workers) | Map lowercase `unable to get current working directory`, `not a git repository (or any ...)`, and missing `root` in `failure()` and `openRepo()` to `409 { missing: true }` |
| `server/test/orch-crew-cli.test.js` | `crew, delegate, spawn, say and report, from the lead to the finished mission` | Product (`server/modules/orchestration/presence.js`) | 2/40 fail (conc=8), 1/6 full-suite scan | 0/40 fail (conc=8) | Snapshot workspace status before `await Promise.all([sessions.list(), sessions.running()])` so a `creating -> ready` transition mid-poll is never misclassified as `ended` |
| `server/test/orch-crew-limits.test.js` *(brief noted `orch-crew.test.js`)* | `a lead whose program ended is noticed, and resume starts it again` | Product (`server/modules/orchestration/missions.js`, `dispatch.js`) | 8/40 fail (conc=8), 4/6 full-suite scan | 0/40 fail (conc=8) | Track workspaces currently being restarted in `missions.resume()` so concurrent `presence.observed()` cannot flip `leadGone` back to `true` or fail open delegations before the new session exists; keep restarted delegations in `starting` until `workspaces.terminal()` resolves |
| `server/test/orch-crew-limits.test.js` | `stop holds the agents and asks for summaries; resume continues` & `maxActive and maxSpawnsPerMission, with what to do instead` | Product (`presence.js`, same root cause as above) | 1/40 fail (conc=8) & 1/6 full-suite scan | 0/40 fail (conc=8) | Fixed by the `presence.js` snapshot fix above |
| `server/test/orch-missions.test.js` | `a member cannot touch the mission beyond its own part` (cascading to `reports go to whoever delegated` & `the lead's report finishes the mission`) | Product (`presence.js`, `delivery.js`, `dispatch.js`, `activity.js`, `crew-api.js`) | 1/6 full-suite scan (presence race) + 1/40 fail at conc=8 (post-shutdown write) | 0/40 fail (conc=8) | Fixed by `presence.js` snapshot fix + `stopped` guards after async awaits in `delivery.js`, `presence.js`, `dispatch.js`, and `activity.stop()` on `shutdown` |
| `server/test/push-routes.test.js` | `a burst is one push with a count, and the next one waits for the gap` (cascading to 3 later tests) | Test (`server/test/push-routes.test.js`) | 6/20 fail (20-worker CPU load), 1/6 full-suite scan | 0/40 fail (conc=4 + 16 CPU workers) | Send the 4-notice burst in a single `/probe/notify` request (`{ batch: [...] }`) so it no longer depends on 4 sequential HTTP round-trips finishing within the 40 ms batching window; unsubscribe in `t.after()` |
| `server/test/preview.test.js` | `refuses to start, and says why, when the origin is not a separate one`, `the listener closes on shutdown` | Test (`server/test/preview.test.js`) | 10/30 fail (3 copies next to 3 of `preview-proxy.test.js`), 1/6 full-suite scan | 0/30 fail (same load) | Every port is assigned by the kernel (`listen(0)`) instead of taken from the fixed range `19350..19399` that four test files share |

---

## Detailed findings

### 1. `server/test/git-vanish.test.js` — "a work tree removed in the middle of a request says so"

- **How reproduced:** Ran `node --test test/git-vanish.test.js` in parallel (`xargs -P 12`): 2 failures in 40 runs, then 3 failures in 100 runs (5/140 total).
- **Captured failures:** Two distinct `500` responses (expected `409 { missing: true }`) from `git remote -v`, which `computeStatus()` runs in parallel with `git status`:
  1. `fatal: not a git repository (or any parent up to mount point /)` (4 of 5 failures)
  2. `fatal: unable to get current working directory: No such file or directory` (1 of 5 failures)
- **Cause (product race):** The test wrapper removes `$PWD` (`rm -rf "$PWD"`) right after `git status` exits while `repo.remotes()` (`git remote -v`) is still running in parallel. Because `rm -rf` unlinks `.git/` contents before calling `rmdir($PWD)`, `git remote -v` can fail in several ways:
  - `getcwd` fails with lowercase `unable to get current working directory` (from git's `strbuf_getcwd`), whereas `repo.js`'s `failure()` only matched capitalized `Unable to read current working directory`.
  - `.git` (or `.git/HEAD`) is unlinked before `$PWD` itself, so `getcwd` succeeds and git fails with `fatal: not a git repository (or any parent up to mount point /)`.
  - Any other git error can happen while `$PWD` is being torn down, and by the time `failure()` runs, `root` no longer exists.
- **Fix (`server/modules/git/repo.js`):**
  - Passed `root` into `failure(fail, result, what, root)`.
  - Mapped `/unable to (?:read|get) current working directory/i`, `/not a git repository \(or any /i`, and `root && !fs.existsSync(root)` to `409 { missing: true }`.
  - In `openRepo()`, also check `!fs.existsSync(root)` or `/unable to (?:read|get) current working directory/i` before returning `notGit`, so a work tree removed mid-`openRepo` also returns `409 { missing: true }`.
- **Verification:** **100/100 passed** (`0` failures) at `conc=12` while 20 CPU load workers were active.

### 2. `server/test/orch-crew-cli.test.js` — "crew, delegate, spawn, say and report, from the lead to the finished mission"

- **How reproduced:** Ran `node --test test/orch-crew-cli.test.js` in parallel (`xargs -P 8`): 2 failures in 40 runs; also failed 1 of 6 runs in a dual-parallel full-suite scan.
- **Captured failure:** `report` exited `5` (`409 crew.noTask`): `ghostdev: you have no open task to report; write to your lead with ghostdev msg send <name> "..."` (once for `builder-helper1`, once for `tester`).
- **Cause (product race):** In `server/modules/orchestration/presence.js`, `read()` started while a newly spawned member's workspace was still `status: 'creating'` (tmux session not yet created). `await Promise.all([app.sessions.list(), app.sessions.running()])` captured `alive` without the new session. While that `await` was still in flight, workspace provisioning finished and patched `ws.status` to `'ready'`. `observe()` then read `app.workspaces.get(id)` *after* the `await`, saw `ws.status === 'ready'` combined with the stale empty `alive` list, and reported `state: 'ended'`. `missions.observed()` immediately called `lost(m, d, 'exited')`, setting the delegation to `'failed'` and clearing the task's `assignee`, so the member's subsequent `ghostdev report` failed with `crew.noTask`.
  - This same race also caused intermittent failures in `orch-crew-limits.test.js` (`maxActive and maxSpawnsPerMission` with `409 crew.noTask`, and `stop holds the agents and asks for summaries; resume continues` timing out on `crew.resume` because `builder`'s delegation was marked `failed`) and `orch-missions.test.js` (`a member cannot touch the mission beyond its own part`, where `tester`'s task had `assignee: null`).
- **Fix (`server/modules/orchestration/presence.js`):**
  - Snapshot each tracked workspace's `status` *before* `await Promise.all([app.sessions.list(), app.sessions.running()])`.
  - In `observe()`, if `!live.length` and the pre-await status was `'creating'`, return `state: 'starting'` instead of `'ended'`, and trigger an immediate follow-up `read()` (`again = true`) when `ws.status` has transitioned to `'ready'`.
- **Verification:** **40/40 passed** (`0` failures) at `conc=8` (run twice: 40/40 after the `presence.js` fix and 40/40 again after the final shutdown-guard edits).

### 3. `server/test/orch-crew-limits.test.js` — "a lead whose program ended is noticed, and resume starts it again"

*(Note: the task brief referred to `orch-crew.test.js`; this test lives in `server/test/orch-crew-limits.test.js`.)*

- **How reproduced:** Ran `node --test test/orch-crew-limits.test.js` in parallel (`xargs -P 8`): 9 failures in 40 runs (8 in this test, 1 in `stop holds the agents and asks for summaries; resume continues`); also failed 4 of 6 runs in the dual-parallel full-suite scan.
- **Captured failure:** `AssertionError [ERR_ASSERTION]: true !== false` at `assert.strictEqual(resumed.leadGone, false)`.
- **Cause (product race):** In `server/modules/orchestration/missions.js`, `resume()` cleared `m.leadGone = false` and set the mission status back to open *before* `await parts.dispatch.restart(m, m.lead)` finished creating the new session (while `m.leadSince` still held the old timestamp from initial assignment). Under load, a concurrent `presence.read()` ran while `app.workspaces.terminal()` was still in flight, observed `state: 'ended'` with `observedAt > m.leadSince`, and `missions.observed()` flipped `m.leadGone` right back to `true` before `resume()` returned.
  - The same pattern existed in `server/modules/orchestration/dispatch.js` `start()` when restarting a dead member (`restarted === true`), which set `d.state = 'open'` before `await app.workspaces.terminal(...)`, and in `dispatch.restart()`, which only refreshed `updatedAt` on the first open delegation for a workspace.
- **Fix (`server/modules/orchestration/missions.js`, `server/modules/orchestration/dispatch.js`):**
  - Added a `restarting` ref-counted `Map` in `missions.js`, populated around the `restart()` loop in `resume()` (in `try ... finally`) and checked in `observed()` so exit detection skips workspaces currently being restarted.
  - In `dispatch.js` `restart()`, refresh `m.leadSince` and `updatedAt` on all open delegations of that workspace once `app.workspaces.terminal()` completes (so any `presence.read()` that started earlier has `observedAt <= leadSince / updatedAt`).
  - In `dispatch.js` `start()`, keep `d.state` as `'starting'` until `await app.workspaces.terminal(...)` completes before marking the delegation `'open'`.
- **Verification:** **40/40 passed** (`0` failures) at `conc=8` (run twice: 40/40 after the `missions.js`/`dispatch.js` fix and 40/40 again after the final shutdown-guard edits).

---

## Other intermittent tests found while loading the machine

During 6 loaded full-suite runs (`node --test` run 2 suites in parallel) and 40-run loaded loops of the affected files, three additional intermittent failures appeared:

### 4. `server/test/orch-missions.test.js` — "the lead's report finishes the mission" (and cascading failures from #2)

- **How reproduced:** Failed 1/6 in the dual-parallel full-suite scan (3 cascading tests from the `presence.js` race in #2). After fixing #2, a 40-run loaded loop (`conc=8`) failed **1/40** on line 218: `assert.ok(!fs.existsSync(P.join(t.app().server.config.stateDir, 'crews', `${mission.id}.jsonl`)))`.
- **Cause (product race):** The test calls `await t.restart()` (stopping the old server and starting a new one on the same `stateDir`) and then calls `POST /crews/missions/remove` on the new server, which deletes `<mission>.jsonl`. Under load, an in-flight `await app.sessions.deliver(...)` from the *stopped* server resolved after shutdown. Because `delivery.js` did not check `if (stopped) return;` after `await`, the stopped server called `messages.mark(...)` -> emitted `'message'` -> `missions.messageSeen()` -> `activity.add()` -> `fs.appendFileSync()`, recreating `<mission>.jsonl` on disk after the new server had removed it. `presence.js` and `dispatch.js` had similar missing post-`await` `stopped` checks.
- **Fix (`server/modules/orchestration/delivery.js`, `presence.js`, `dispatch.js`, `activity.js`, `crew-api.js`):**
  - Check `if (stopped) return;` after `await` in `delivery.js` (`deliverTo` and `onPrompt`), `presence.js` (`read` and hook listener), and `dispatch.js` (`drain` and `finished`).
  - Add `activity.stop()` (no-op `add()` once stopped) and call it on `shutdown` in `crew-api.js`.
- **Verification:** **40/40 passed** (`0` failures) at `conc=8`.

### 5. `server/test/push-routes.test.js` — "a burst is one push with a count, and the next one waits for the gap"

- **How reproduced:** Failed 1/6 in the dual-parallel full-suite scan (cascading into 4 test failures in the file), and **6/20** when run under 20-worker CPU load.
- **Captured failure:** `AssertionError: 3 == 4` or `2 == 4` on `assert.equal(one.count, 4)`, followed by cascading failures in `finished work is pushed only to devices that asked for it` (`'notice' == 'mission.done'`), `a busy service is retried...` (timeout), and `unsubscribing stops the pushes` (`4 == 0`).
- **Cause (test timing + cleanup):** The test configures `windowMs: 40` and sent the 4 burst notices as 4 sequential HTTP POSTs (`for (let i = 0; i < 4; i++) await notify(...)`). Under CPU contention, 4 sequential HTTP round-trips exceeded 40 ms, so the batcher flushed after 2 or 3 notices and held the remainder for `gapMs: 400`. Because the test threw before reaching `await unsubscribe(dev)`, the leaked subscription also caused 3 subsequent tests to fail.
- **Fix (`server/test/push-routes.test.js`):**
  - Updated the test's `/probe/notify` route to accept `{ batch: [...] }` so all 4 burst notices are submitted synchronously in one request and enter the same 40 ms batching window regardless of CPU load.
  - Registered `t.after(() => unsubscribe(dev))` so cleanup always runs.
- **Verification:** **40/40 passed** (`0` failures) at `conc=4` with 16 CPU load workers.

### 6. `server/test/preview.test.js` — "refuses to start, and says why, ..." and "the listener closes on shutdown"

A first pass (2026-12-28) saw `the listener closes on shutdown` fail once in six full-suite scans, could not reproduce it standalone and left it alone. A second pass (2026-12-29) reproduced it and fixed the cause.

- **How reproduced:** Three copies of `preview.test.js` next to three copies of `preview-proxy.test.js`, five rounds: **10 of the 15 `preview.test.js` runs failed**, nine in `refuses to start, and says why, when the origin is not a separate one` with `Missing expected rejection: nothing listens`, one with `no free port`.
- **Cause (test):** `preview.test.js`, `preview-proxy.test.js`, `preview-e2e.test.js` and `automations.test.js` all take their ports from the fixed loopback range `19350..19399`, scanning upwards, and `node --test` runs the files at the same time. Both failing tests assert that nothing listens on a port this file had just probed as free (`freePort()`: bind, then close) or had just closed (the preview listener after `shutdown`). Any other process scanning the same range binds exactly that port next, so the request that must be refused is answered by a stranger. No timeout is involved.
- **Fix (`server/test/preview.test.js`):** the API server, the preview listener, the probe and the dev servers all listen on port `0` and read the port the kernel assigned. Those ports are outside the shared range and are not handed to a scanning neighbour; the fixed range and the "first free port at or after" scan are gone from this file.
- **Verification:** the same load, ten rounds: **0/30** `preview.test.js` failures.
- **Left as it is:** `preview-proxy.test.js` still uses the shared range and hardcodes `19399` as "a port nobody listens on". It failed 1/30 in that run (`GET /abcd1234/19399/`), but only because copies of itself ran side by side, which a normal suite run does not do; it would need the same change if it is ever seen failing in the suite.

---

## Full suite check

Final run of `cd server && node --test 2>&1 | grep -E "^# (tests|pass|fail)|^not ok"` passed with `0` failures (636 tests, 635 pass, 0 fail, 1 skipped/platform-gated — recorded in the final commit/report).
