# Contributing

Bug reports, ideas, corrections of a guide and code are welcome, and so is the news that something works, or does not, on a device nobody has tried.

- A bug or an idea: [an issue](https://github.com/hacktheghost/ghostdev/issues/new/choose). A security problem: [SECURITY.md](SECURITY.md), never an issue.
- A small correction: a pull request, without asking first.
- A new feature, a new dependency or a change of how something is stored: an issue first, so that nobody writes what cannot be merged. [ROADMAP.md](ROADMAP.md) says what is wanted next, and [docs/adr/](docs/adr/) why the large decisions are as they are.

Everyone follows the [code of conduct](CODE_OF_CONDUCT.md).

## Reporting what you tried

[docs/status.md](docs/status.md) lists what nobody has run yet: real phones, Safari, some agent CLIs. The issue form "I tried it on something new" asks for what is needed. No code required.

## Getting it to run

You need Linux (WSL works for most of it), Node.js 20 or newer, git, tmux and, for terminals in the browser, ttyd. There is nothing to install and nothing to build: the server, the interface, the relay and the Telegram bot have no packages.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
scripts/ui-stack.sh --open --demo --ttyd --fake-agent
```

This starts a throwaway ghostdev on free ports, with a demo project and a stand-in agent, prints its address, and removes everything when you press Ctrl-C. It does not touch an installed ghostdev, your tmux or your agents. Its other options are in the header of [the script](scripts/ui-stack.sh); [docs/qa/README.md](docs/qa/README.md) shows how to drive it and take pictures with headless Chromium.

[ARCHITECTURE.md](ARCHITECTURE.md) shows where things are.

## Tests

```bash
(cd server && node --test --test-concurrency=4)   # server, 3 to 10 minutes
node --test web/js/*/test/*.test.js               # interface logic, seconds
node --test telegram/test/*.test.js               # Telegram bot
bash install/test/install.test.sh                 # installer, in a folder of its own
bash config/test/ghostdev-ttyd.test.sh            # what starts a terminal
```

One file: `node --test server/test/roots.test.js`.

**Go easy on the machine.** The server suite starts real servers, tmux and git, and by default one process for each core. On a computer you share, or while agents work, keep `--test-concurrency=4`, and run one heavy thing at a time. Run the files of the part you changed while you work, and the whole suite once at the end.

A test that needs a program you do not have (ttyd, nginx, PostgreSQL, Chromium, a Node with SQLite) is skipped and says which. [docs/qa/flaky-tests.md](docs/qa/flaky-tests.md) lists the ones that have failed under load.

The desktop application, only if you change `desktop/`; [desktop/README.md](desktop/README.md) says what to install:

```bash
cd desktop
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

### What GitHub runs

| Workflow | When | What |
|---|---|---|
| [`ci`](.github/workflows/ci.yml) | Every pull request and push to `main` | The suites above on Ubuntu, the server on Node 20 and 24, shellcheck, and the server on Windows |
| [`docker`](.github/workflows/docker.yml) | When something of the image changes | Builds the image and waits until it is healthy |
| [`desktop`](.github/workflows/desktop.yml) | A tag `desktop-v*`, or by hand | The Rust tests, the installers of Windows and Linux, and every page of the Windows installer |
| [`release`](.github/workflows/release.yml) | A tag `v*`, or after `desktop` passed on a tag | Publishes a release ([how](docs/releasing.md)) |

**Windows.** You do not need one. The server's tests run there on every pull request, on the session host of the desktop application instead of tmux. When one fails only there, the summary of the job names it, and [docs/qa/windows-server-tests.md](docs/qa/windows-server-tests.md) has the usual causes: a path with `\`, a `#!` script, a file still open. Skip a test on Windows only when what it tests does not exist there, and give the reason in the `skip`.

## Code

- **No dependencies** in `server/`, `web/`, `relay/` and `telegram/`, and no build step. What a package would do is written here in the few lines that are needed, or not done.
- Plain JavaScript: CommonJS on the server, modules in the interface. Two spaces, single quotes, semicolons; `.editorconfig` sets the rest. Rust is formatted with `cargo fmt`.
- Look at the file next to yours and write like it. A server feature is a module in `server/modules/`; one of the interface is a folder in `web/js/` that the app works without.
- A comment says **why**: the case that broke, the system that behaves differently. Not what the line does.
- A new route goes into the table of `server/lib/access.js` with the least role it needs (a test fails without it) and into [docs/api.md](docs/api.md).
- What a user reads exists in English, Spanish, Portuguese and French, in `web/js/i18n/` or the module's own file. If you do not speak one, write the English there and say so in the pull request.
- Everything works with the keyboard and at 390 pixels, and respects reduced motion. Colours and shapes: [docs/design/brand.md](docs/design/brand.md).
- Never run a string through a shell when a list of arguments will do. What comes from a repository, a web page or an agent is untrusted: [docs/SECURITY.md](docs/SECURITY.md).

## Documents

The guide of a feature changes in the same commit as the feature. Say what was seen working and what was not run; "should work" belongs in neither. Examples use `example.com`, `192.0.2.x`, and names like Ada and `devbox`, never real hosts, people or addresses.

[README.md](README.md) and [README.es.md](README.es.md) change together. `server/test/docs.test.js` compares them, and fails on a link in any document that leads nowhere.

`SECURITY.md`, the support page and others have blocks written by `node scripts/publisher.mjs`: change `server/data/publisher.json`, not the block ([docs/publisher.md](docs/publisher.md)).

Notes about your own installation can live in `.local/`, which git ignores.

## Commits and pull requests

- One line that says what is different now, in the present or as a plain statement, usually with the part first: `Companies: open the one that was asked for before the list has come`, `Do not release an agent whose screen cannot be read`. No `feat:` or `fix:` prefixes.
- Below it, when it is not obvious, why, and what was not checked.
- One change per commit where that is possible. A pull request may have several.
- Work done with an agent is welcome and is held to the same standard: you have read it, run it and can explain it. Keep the `Co-Authored-By` line the agent adds.
- What a user notices gets a line in [CHANGELOG.md](CHANGELOG.md), under **Added**, **Changed**, **Fixed** or **Security** of the version at the top.

Contributions are made under the [licence of the project](LICENSE).
