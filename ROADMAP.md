# Roadmap

What comes next, in order, and what is known to be missing. No dates: this says what matters, not when it will be there. What has changed is in the [changelog](CHANGELOG.md), and what has been tried in [docs/status.md](docs/status.md). An idea that is not here: [open an issue](https://github.com/hacktheghost/ghostdev/issues/new/choose).

## Now

- **3.0**, the first release of what is described in the README, and a desktop preview built from the same code.
- **Agents that know they are in ghostdev.** An agent in a ghostdev session should know what it can do there without being told: propose a crew when it is asked for a team, publish an artifact, use the browser. One catalogue of what is there, `ghostdev` commands to propose crews, and a measure of whether agents use it.
- **Desktop updates**: a clear version for each build, and channels to choose from.
- **Setting up agents**: installing and signing in to an agent without leaving ghostdev, on every system.

## Next

- **Real devices.** Phones and tablets, Safari and Firefox, a screen reader, SmartScreen and the native folder dialog on Windows, a second machine over real SSH, a real identity provider. [You can help](CONTRIBUTING.md#reporting-what-you-tried).
- **Real agents from end to end.** Codex, Gemini CLI, opencode, Copilot CLI, Kiro CLI and Pi come from their vendors' documentation; companies and providers have run mostly with stand-ins.
- **ghostdev's own MCP server for more agents** than Claude Code and Qwen Code.
- **MCP servers of plugins in the hub**, and the hub's secrets in a file of their own rather than in the state.
- **A memory limit per agent** as part of the normal installation.
- **Signed desktop updates** that install themselves.

## Later

- The desktop application for macOS, and for ARM.
- Shared terminals for several people on the desktop application, as the server has them.
- Pictures for the four empty screens that still have none ([list](docs/design/art-gaps.md)).

## Known loose ends

- Two checks fail now and then under load: `scripts/ui-roles-check.mjs` and `server/test/usage-qwen-screen.test.js` ([more](docs/qa/flaky-tests.md)).
- On Windows, a server run by Node alone, without the desktop application, can leave processes behind when a command is stopped.

## Not planned

- A hosted service, accounts or telemetry.
- Calling models directly: ghostdev runs the agents you have.
- A sandbox. Agents work with the rights of their user; run ghostdev in a virtual machine or a container if you need a wall.
