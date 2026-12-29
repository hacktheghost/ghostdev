# Harness manager

**Status: the server API is complete and the app has the screen ("Agent setup" in the sidebar).** Seen working in a browser: creating and editing the project's `CLAUDE.md`, adding a permission rule to `.claude/settings.json`, and the history of both. The editors for skills, subagents, commands, rules, hooks and MCP servers, the trash and restoring from history have not been run. Details: [qa/ui-smoke-v3.md](qa/ui-smoke-v3.md). API: [api.md](api.md#harness).

It shows what Claude Code loads for a project and edits those files safely: memory (`CLAUDE.md`), rules, skills, subagents, commands, hooks, MCP servers and permissions, with problems it can detect and which definition wins when two have the same name. It reads the project's own checkout, not the workspace worktrees.

- **Project files** can be written. **Your own files under `~/.claude`** are read only unless `GHOSTDEV_HARNESS_USER_WRITE=true`, and each request must say `scope: "user"`. They are visible only when `~/.claude` is inside the files root. Files of parent folders are read only.
- **Secrets** are replaced by placeholders, and saving keeps the real value unless you replace the placeholder. Detection is by key names and known token formats, so it can miss some. It is not access control. A placeholder is turned back into its value only where that value stays hidden: moved into a rule, a note or a key that is not secret, the save is refused (`harness.secret`).
- **Safe edits.** A save names the version it was based on and is refused if the file changed. Settings and `.mcp.json` must remain JSON objects. Deleted items go to a trash in the state directory and can be restored. Changes are recorded in an audit list (who, when, which file; not the contents). The user name is recorded only for requests through a proxy listed in `GHOSTDEV_TRUSTED_PROXIES` (`via: "proxy"`); otherwise `user` is empty (`via: "local"`).
- It is turned off with `GHOSTDEV_FILES_ENABLED=false`, and cannot write with `GHOSTDEV_FILES_READONLY=true`.

Requests that carry an agent token header are refused. An agent is still a process of the same user and can edit these files directly or call the API without the header: this is a workflow guard, not a security boundary.
