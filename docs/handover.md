# Handover: what is open

Written on 2026-12-31 by the lead of the mission that built 3.0, for whoever carries the work on:
the company of agents that develops ghostdev, and its chief. It says what is done, what is open,
and how each open item is known to be finished. [ROADMAP.md](../ROADMAP.md) has the direction;
[CONTRIBUTING.md](../CONTRIBUTING.md) has how work is checked.

## Direction, set by the owner

ghostdev grows in **trust**: a user leaves agents working alone and relies on what they deliver.
One measure guides the work: hours of agent work without a human that end in an accepted result.

1. Unattended work that can be trusted: every delivery checked by tests and in a browser before
   it counts as done, a record of what each agent did and why, easy undo, cost per result.
2. The phone as the main control: approve, answer and redirect agents; notices that matter,
   answers in one tap, voice.
3. Any agent and any model on the user's own machine, with no account of ours and with caps on
   spending; the cheapest model that is good enough for each task.

Not now: more surface. The database panel, plugins and the agents' browser exist: deepen them.
Companies of agents are not the headline until one shows with numbers that it produces more than
it costs.

**The next big piece is the website that promotes the product.** It is an objective of Product.

Product decisions belong to the chief; each is written with its date and reason in
`docs/decisions.md` (to be created with the first one). The owner keeps: the legal name and
licence, money, keys and credentials, his own infrastructure, and anything published in his name.

## State on 2026-12-31

- The mission branch holds everything, and is what runs on the owner's server.
- Pull request #1 brings `main` up to it. **`main` has not been moved**: it waits for `ci-ok`.
- Desktop previews are tagged `desktop-v0.1.0-preview.N`; the last is 32.
- The update server of the desktop application is up and empty. The signing keys exist; the
  public halves are in `server/data/publisher.json`.

Last full check of the branch, on Linux: server suite 1488 tests, 0 failed, 2 skipped; web tests
473 of 473; installer 140 of 140; terminal launcher 39 of 39; sixteen browser checks clean.

## Open, in order

### 1. `ci` is red on Node 20 only

Three runs, three different failing tests, always in the Node 20 leg: a browser test, then
"the end of a mission lets a turn end first" (fixed: the test did not wait for the turn), then
two resume tests ("Claude Code sessions of one workspace each resume their own conversation, one
at a time", "Codex resumes the session its own record names"). Node 24 and Windows are green on
the same commits. Look for what is common to that leg before fixing tests one by one. Work in
progress is on the branch `worktree-agent-ad56bdc6a9011c160`.

Done when: `ci-ok` is green twice in a row on the pull request.

### 2. The desktop application updates itself: not proven on Windows

In the `desktop` workflow everything passes (Rust tests, both builds, the installer, installing
over an older version with a session running, Linux packages, the server tests) except the last
Windows step, "The older version updates itself to this one". It now drives the real window and
presses the button, then stops at `timed out waiting for what is new, noted`. Whether the update
itself completed is not known yet; the artifact `windows-update-logs` of the run says. This was
also the first run with the real signing secrets. Work in progress is on the branch
`worktree-agent-a4180c1b906994b4d`.

Done when: that step is green on a new tag, the `updates` job produces `ghostdev-updates`
(not `-UNPROVEN`), and one manual try on a real Windows, from an application that is not
elevated, went from one preview to the next by itself.

Then: publish that artifact to the update server ([desktop-updates.md](desktop-updates.md),
"Putting a version there"). The owner does this, or says who does.

### 3. Move `main`, then the first release

When 1 is done: fast-forward `main` to the mission branch (the commands are in
[releasing.md](releasing.md)), add the ruleset that requires `ci-ok`, upload the social preview
picture. The first numbered release waits for the licence (below).

### 4. The website that promotes the product

A static site in `site/`, English and Spanish, no trackers, understood in thirty seconds: what
ghostdev is, a demo recorded from the product, the three reasons above, an honest comparison with
Deska and Orca, downloads fed by the release channel, install in one minute. Lighthouse 95 or
more at 390 and 1440 px, and a check that fails on a stale link, download or screenshot.
Delivered ready to publish, with a proposal for the owner about domain and hosting. Nothing goes
public without him.

### 5. One piece of work was done twice

The branch `eng-lead-ghostdev-s-mcp-server-reaches-every-cli` gives every CLI ghostdev's own MCP
server; so does the capabilities catalogue that was merged (`server/data/capabilities.json`,
`server/modules/mcp-hub/own-tools.js`). They conflict in eight files. Rebase the branch on the
mission branch and keep only what the base lacks, such as what was seen for real with Antigravity
CLI and Qwen Code.

### 6. Never tried for real

Almost everything was checked with stand-in agents and a headless browser. Not tried:

- A real session on a model provider (DeepSeek), start to end; `ghostdev agent start` on Windows
  and in the desktop application.
- Real agent CLIs with the capabilities index and the MCP tools: Codex, Copilot and Pi take their
  arguments from documentation only; the minimum versions are cautious guesses.
- Installing real agent packages on Linux and macOS; on Windows only what the workflow installs.
- Real phones, a screen reader, the native folder dialog, SmartScreen, the guard under real
  memory pressure, a real SSH machine.
- The Docker quick start: the image builds and is healthy in CI, nobody has followed the README.
- A crew proposed by a real agent from the owner's own words ("put together a team for …").

### 7. Product decisions waiting for the chief

Sent to the chief as messages, with what the builders recommend: automatic updates of installed
agents; PowerShell from the ZIP; what a paired phone may change; Kiro without a checksum; update
channels; proposing a crew without a prompt; importing agent files of the home folder; defaults
of companies; the per-agent memory limit; `run-heavy` without asking; provider caps and providers
that store data abroad on private repositories; what "remove my data" removes; logos of other
services; an unattended member on a provider now waits before commands (this stops the Red team,
which runs on DeepSeek); pressing Enter on one known notice.

### 8. Loose ends

- `ui-roles-check` failed once in three early in the day ("an editor's comment names them, and is
  theirs to delete"); cause not found. `usage-qwen-screen.test.js` fails now and then under load.
- On Windows one start of Git Bash printed nothing for ten seconds in a status-line test; the
  test retries once, the cause is unknown.
- `desktop.yml` keeps its own copy of the Windows server tests, because it has one step more
  than the shared workflow.
- With a spending cap reached, the usage figures push the top bar onto two lines at 390 px.
- On the Linux desktop packages `ghostdev` is not in the PATH of plain terminals.
- MCP hub: servers that come with plugins are not in the hub; headers and environment values are
  not in the secrets folder yet.
- Four illustrations are still placeholders.

### 9. Only the owner

The legal name, entity, domain and support contact (placeholders in `server/data/publisher.json`);
the licence (`LICENSE` says MIT, the desktop packages say `LicenseRef-undecided`); a code-signing
certificate (not for now); publishing to the update server; approval for the logos of other
services, or going back to letters.

## Rules that kept the machine alive

One heavy job at a time (the full server suite, any browser check, any cargo command), through
`ghostdev run-heavy` or `flock /tmp/ghostdev-heavy.lock nice -n 15`; the server suite with
`node --test --test-concurrency=4` from `server/`; no Rust build unless Rust changed; throwaway
servers only through `scripts/ui-stack.sh`. A member's report is a claim: open the files, run the
tests, look at the page.
