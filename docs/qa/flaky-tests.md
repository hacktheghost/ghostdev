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
| `server/test/api.test.js` | `tmux sessions: list, peek, send, rename, kill` | Test (`server/test/api.test.js`) | 5/24 fail (conc=8 + 16 CPU workers) | 0/64 fail (same load) | Wait for the session to be listed instead of sleeping 1.1 s (the list is cached twice, 1 s + 0.3 s); wait for `cat`'s answer before typing the next line |
| `server/test/chat-antigravity.test.js` | `live appends, pending questions, and conversation switches work without hooks` | Product (`server/modules/chat.js`) | 2/40 fail (conc=12 + 24 CPU workers) | 0/80 fail (same load) | Read the conversation map before the session list, one run at a time per workspace, so an old session list is never paired with a newer conversation |
| `server/test/terminal-host.test.js` | `host: 12 kill` | Product (`desktop/host/src/session.rs`) | 6/24 fail (conc=8 + 16 CPU workers, real `ghostdev-host`) | 0/48 fail (same load) | Raise the session's `ended` flag after the host has taken it off its list, not before |
| `server/test/preview-proxy.test.js`, `preview-e2e.test.js`, `automations.test.js`, `preview.test.js` | several (`a dev server started in a workspace terminal ...`, `refuses to start ...`, `a port taken over ...`) | Test (those four files, `server/test/helpers/ports.js`) | 2/36 fail, then 2/48 fail with kernel ports alone (conc=6 + 12 CPU workers, the files together) | 0/60 fail (same load) | No fixed port range in any test file; a port that must stay dead is held (`heldPort()`), not merely probed |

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

## Second round (2026-12-29): four more files

Reproduced with copies of one file run side by side next to busy loops (`node -e 'for(;;){}'`), on the same 20-core host while other work kept its load between 20 and 50. "conc" is how many copies ran at once, "CPU workers" how many busy loops. Scripts and logs were kept outside the repository.

### 7. `server/test/api.test.js` — "tmux sessions: list, peek, send, rename, kill"

- **How reproduced:** 24 runs, conc=8, 16 CPU workers: **5 failed**, all in the subtest `list and exact-match targets` with `Cannot read properties of undefined (reading 'claude')`: the session created a moment before was not in `GET /sessions`. After the first fix, 48 more runs showed a second, rarer failure (**1/48**) in `send and peek`: the screen read `-l ; $(x) ñ ❯;`, `tail\;-l ; $(x) ñ ❯;`, an empty line, `tail\;` instead of each line twice.
- **Cause 1 (test, wrong assumption about the product):** the test creates sessions with `tmux` itself, behind the server's back, and waited a fixed 1100 ms "for the 1 s cache". There are two caches, one on top of the other: the tmux listing (`lib/tmux.js`, 1000 ms) and the annotated snapshot built from it (`lib/sessions.js`, 300 ms). A trace of a failing run shows it: tmux listed at `t0 - 67 ms` (before the session existed); a snapshot built at `t0 + 848 ms` took that listing, 915 ms old and still valid; the test asked at `t0 + 1104 ms` and got the snapshot, 256 ms old and still valid. An answer can be up to 1.3 s behind tmux, so 1.1 s was never enough; load only shifted the monitor's timer into the bad phase more often. Sessions the server creates, renames or kills itself are not affected: those calls drop both caches.
- **Cause 2 (test, a real terminal race):** the test typed two lines into `cat` one right after the other. The terminal echoes what is typed at once and `cat` answers when it is scheduled; on a busy machine the echo of the second line arrived before `cat`'s answer to the first.
- **Fix (`server/test/api.test.js`):** `find()` asks `GET /sessions` until the session is there (or, for the Claude detection, until it is no longer `shell`), for at most 10 s, and the final "no sessions left" check asks until the list is empty. `send and peek` waits until the screen shows the line twice before it types the next one, and for `after` twice instead of sleeping 200 ms. No fixed sleep is left in the test.
- **Not changed:** the product. Being up to 1.3 s late for a session made outside ghostdev is what the two caches are for.
- **Verification:** **0/64** at conc=8 with 16 CPU workers.

### 8. `server/test/chat-antigravity.test.js` — "live appends, pending questions, and conversation switches work without hooks"

- **How reproduced:** 24 runs at conc=8 with 16 CPU workers passed; 40 runs at conc=12 with 24 CPU workers: **2 failed** with `finished session S1 keeps CID: 1 !== 2`: the first session showed the transcript of the second session's conversation.
- **Cause (product race, `server/modules/chat.js`):** Antigravity has no hooks, so which conversation a session is on is read from `cache/last_conversations.json` (folder to conversation), and when several sessions share a workspace only an unremembered one or the newest live one is updated. `syncNonHook()` took the session list first and read the map afterwards, and the open-session watcher (every `watchMs`) ran it next to the request's own run. A watcher run that had listed the sessions while the first one was still alone and busy, and read the map after the second session had started its conversation, saw "the newest live session is S1, the folder is on conversation 2" and remembered conversation 2 for S1. Nothing puts that right later: S1 is remembered and no longer the newest live one, so it is never looked at again. A real second `agy` session started while the first one is finishing can do the same.
- **Fix (`server/modules/chat.js`):** the map is read first and the sessions are listed after it, and the runs for one workspace go one at a time. The session list is then never older than the map. The opposite pairing (an old map, a new list) can give a new session the previous conversation for one look; the next look corrects it, because that session is the newest live one. A list the caller already holds (the `sessions` event, the watcher) is only used to know which adapters to ask.
- **Regression test:** `a session list from before the second session started cannot move the first one to its conversation` delivers a stale list through the `sessions` event after the second session exists. It fails without the fix (the first session shows 1 step instead of 2) and needs no load.
- **Limit:** in the product the list comes from `sessions.list()`, which keeps its answer for 300 ms, so a list asked for after the map can still be one made up to 0.3 s before it, and the wrong pairing is then still possible. Asking for a fresh list on every look would run tmux for every chat poll; that was not done. The test's session list is not cached, so the test itself is exact.
- **Verification:** **0/80** at conc=12 with 24 CPU workers.

### 9. `server/test/terminal-host.test.js` — "host: 12 kill"

This file only runs with `GHOSTDEV_HOST_BIN` set (it is skipped otherwise, also in the plain suite). It was run against `ghostdev-host` built from this tree (`cargo build` in `desktop/`).

- **How reproduced:** 24 runs, conc=8, 16 CPU workers: **6 failed**, all at `assert.strictEqual(await find('one'), undefined)` right after `backend.kill('one')` had answered `{ ok: true }`: the list still had the session.
- **Cause (product race, `desktop/host/src/session.rs` and `host.rs`):** the host's `kill` request ends the processes and waits for `Session::wait_ended()`. The session's driver thread raised that flag at the end of `finish()` and only then called `on_end`, the callback in which the host removes the session from its list and announces `exit`. A `list` request that arrived between those two steps still returned the session. The window is two statements wide; it opens when the driver thread loses the CPU there.
- **Fix (`desktop/host/src/session.rs`):** the driver thread raises `ended` after `on_end` has returned. Whoever waits for the end of a session now finds it gone from the list, which is what the comment on `Session::kill` already promised. The one unit test that read the flag right after `on_end` waits for it instead.
- **Verification:** **0/48** at the same load; `cargo test -p ghostdev-host`: 62 unit tests pass, `cargo clippy` clean. The integration tests (`--test host`) passed 3 runs out of 4: `a_terminal_client_that_stops_reading_is_dropped` timed out once, right after a build with the load at 45, waiting for 40 MB to go through `tr` in a debug build. It does not involve the end of a session and was not looked into.

### 10. The shared port range: `preview-proxy.test.js`, `preview-e2e.test.js`, `automations.test.js`, and `preview.test.js` again

- **How reproduced:** `preview-proxy.test.js` alone never failed (0/24). Run together with the two other files that still used the range `19350..19399`, 36 rounds at conc=6 with 12 CPU workers: **2 failed**, both in `preview-e2e.test.js` (`Missing expected rejection`: after the server closed, another process answered on the preview port; and `timed out waiting for the proxy`: the preview port found free was taken before the server bound it).
- **Cause 1 (tests):** the fixed range shared by the files, as in finding 6. Those three now ask the kernel for every port, as `preview.test.js` already did.
- **Cause 2 (tests), found on the way:** with all four files on kernel ports, 48 rounds still had **2 failures**, in `preview.test.js`, `refuses to start ...: Missing expected rejection: nothing listens`. "Listen on port 0, close, use the number" only finds a port that was free. With many processes asking the kernel for ports at the same time, the same number is handed out again within the test: the test probed a port, then booted thirteen servers, then expected nothing to listen on the probed port. The same pattern made `a port taken over ...` fail once (`mine did not start`, `EADDRINUSE` on a port probed as free).
- **Fix (`server/test/helpers/ports.js`, the four files):**
  - `listen(server)`: a port from the kernel; no test file names a port range any more.
  - `heldPort()`: a port nothing listens on and nobody can take. It is the local end of a connection the test keeps open: a connect to it is refused, an explicit bind fails with `EADDRINUSE`, and the kernel does not give it to a listener (20000 requests for a port never returned a held one). `preview-proxy.test.js` uses it for its dead port and its unlisted port; `preview.test.js` holds the port while it checks that the misconfigured servers do not listen, and starts the server that must work on another, fresh port (connections of other processes may leave from the same local port as a held one, so it cannot be listened on right after release: 2 to 3% of the tries here).
  - `preview.test.js`, `a port taken over ...`: the first dev server picks its own port instead of binding one probed beforehand.
- **Seen once and not reproduced:** in one of 60 rounds `preview.test.js` failed twice in the same process with `a port of another workspace: 200 !== 403`. The likely cause is in the test: its IPv6 dev server (`::1`) can get the port number an IPv4 one already has, and then one workspace owns "the port of another workspace" for the whole run, which fits two failures in one process. Measured, the kernel does that about once in 4000 pairs here. The test now asks for another port when that happens. 160 further runs of the file with the failing request traced did not show it again, so the cause is not confirmed.
- **Left as it is:** two checks still assume that a port stays free for a moment: `preview-e2e.test.js` boots a server on a port probed just before, and both preview files expect a refused connection right after a listener closed. The window is milliseconds and the port now random, not the next one in a range everybody scans; neither failed in the runs below.
- **Verification:** the four files together, 60 rounds at conc=6 with 12 CPU workers: **0/60**. `preview.test.js` alone, 160 runs at conc=8 with 14 CPU workers: **0/160**.

---

## Third round (2026-12-30): three more files

Same host. "Before" and "after" are 20 runs of one file, four at a time, next to 40 busy loops (load average between 22 and 62 at the end of a set).

### 11. `server/test/git-reads.test.js` — "a result is reused only for a moment"

- **How reproduced:** **16/20 failed.**
- **Cause (test):** the cache keeps an answer for 250 ms, and the test expected a second read to come from it. On a busy machine more than 250 ms pass between the two reads, and running git again is then what the cache should do. The product was right and is unchanged.
- **Fix (test):** `setTimeout` is mocked: after 249 ms git is not asked again, after one more it is.
- **Verification:** **0/20** at the same load.

### 12. `server/test/stats-machine.test.js` — "createStats answers one machine model and keeps the old fields"

- **How reproduced:** 1/20 with 40 busy loops, **5/20** with 100.
- **Cause (test):** the relayed machine is a fixture with its CPU at 99%, and the "local" one it is compared with was the real machine: at 100% the order changes.
- **Fix (`server/lib/stats.js`, test):** `createStats` takes its local readings (`cpu`, `mem`, `disk`, `load`, `temp`) as an option; the tests give fixed ones and compare exact values. The defaults are the readings used before.
- **Verification:** **0/20** with 40 busy loops, **0/20** with 100.

### 13. `server/test/agent-versions.test.js` — "answers are cached: neither the CLIs nor the registry are asked twice"

- **How reproduced:** not by load: 0/20 here, and 0/56 with 60 busy loops, 14 at a time. A cause was found by reading and then forced: `GET /stats` asks `claude` and `agy` for their version once, in the background, when the server starts. If that call is late, it lands between the two counts of the test. With the call held back for 6.5 s the test fails every time (9 calls instead of 8). That this is what failed in the full suite is an inference.
- **Fix (test):** the count leaves out those two programs' lines, which are not the module's. The stand-in that hangs does so for 120 s and the limit for "does not hold the others" is 60 s, so that a slow machine is not mistaken for a wait.
- **Verification:** **0/20** at the same load, and 8/8 tests pass with the call held back.

---

## Fourth round (2026-12-30): two browser checks

`scripts/ui-roots-check.mjs` and `scripts/ui-pick-check.mjs` had each timed out once at the end of a long sequence. "Before" ran from a copy of the commit before the fix; "busy" is three runs at a time beside 30 busy loops (load 42 to 51). Other people's stacks were running on the machine during all of it, so no run had it entirely to itself.

| Check | Before | After, one at a time | After, busy |
|---|---|---|---|
| `ui-roots-check` | 7/10 fail | 0/10 | 0/15 |
| `ui-pick-check` | 0/10; busy 1/15 | 0/10 | 0/15 |

### 14. `ui-roots-check.mjs` — "timeout (while --click-if #more-settings)": a defect of the product

- **Cause:** a terminal took the keyboard whenever its connection opened or came back (`terminal.focus()` in ttyd's page and in `web/term/term.js`). The interface sees a frame take the focus as the window losing it, and closes the open menu. The check opens the menu of the top bar while the first terminal is still connecting; a person met the same thing at every reconnection, and lost the focus of the field they were typing in.
- **How shown:** with a menu open, `POST /__proxy/drop` closed it every time, at 1440 and at 390 px. `ui-reconnect-check.mjs` now has that case and one with a text field; both fail on the code before the fix.
- **Fix (product):** `web/js/terminal/frames.js` makes the call of that moment do nothing. The interface gives the keyboard itself when a terminal is ready, and not while a menu or dialog is open or on a touch screen.
- **Fix (driver):** `--click` and `--click-if` of `ui-shot.mjs` waited until the timeout of the whole run for an element that had been there and went away. They say so after 10 s.

### 15. `ui-pick-check.mjs` — "timeout (while --wait .or-port)": only load

- **Cause:** two races of the check with a page that is still loading, seen by recording the state of the page when it got stuck (4 times, five pages at a time beside 30 busy loops). Panels come with their modules, and the menu of all panels was opened before Browser was in it (3); or the tabs moved between measuring where to click and clicking, and Files got the click (1).
- **Fix (checks):** `ui-pick-check`, `ui-preview-check` and `ui-agent-browser-check` wait, for up to 30 s, until the panel is there. `ui-shot.mjs` clicks once the element has stopped moving and is what the click would reach, for up to 3 s. A panel that never comes, or a step that hangs, still fails.

---

## Full suite check

After the first round: `cd server && node --test` passed with 636 tests, 635 pass, 0 fail, 1 skipped (`terminal-host.test.js`, which needs `GHOSTDEV_HOST_BIN`).

After the second round (2026-12-29): 687 tests, 686 pass, 0 fail, 1 skipped (the same file). That file run on its own against the host built from this tree: 19 tests, 19 pass.
