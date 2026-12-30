# Plugins

A plugin is a folder with a manifest, `ghostdev-plugin.json`. It can bring one or more of:

| Kind | What it is | Where it takes effect |
|---|---|---|
| **theme** | colours for the interface and the terminals | on each device that chooses it (Settings, Appearance) |
| **panel** | a page shown as a tab of the right panel, in a closed frame | the whole server |
| **skill** | a folder of instructions for Claude Code | one project, or your own `~/.claude` |
| **MCP server** | an entry in the `.mcp.json` of a project | one project |

There is no store and no account. Plugins come from a folder on the server, from a git address, or from the small catalog that ships with ghostdev (`plugins/catalog.json`, with the examples in `plugins/examples/`).

## Using plugins

Settings, Plugins. **Install** copies the files the manifest names into the state directory; nothing is run and nothing takes effect. **Enable** first shows what the plugin asks for: its kinds, the files it writes, the text of every file, the exact command or address of an MCP server, the environment variables it reads. Only the button in that dialog enables it. **Look for an update** fetches the plugin again and shows the new version in the same way before using it. **Remove** takes everything out.

- A skill or MCP server is enabled per project, and can be enabled in several. Skills can go to `~/.claude` when `GHOSTDEV_HARNESS_USER_WRITE=true`.
- What is in the way is never overwritten: a skill folder or MCP server with the same name stops the change.
- What you edited afterwards is yours: disabling or removing leaves it and says so, and an update stops. A skill that is taken out goes to the trash of the [agent setup](harness.md).
- A secret an MCP server needs can be typed in the dialog. It is written to the project's `.mcp.json`, which is often committed, and is never shown again. Left empty, the agent reads it from its environment (`${NAME}`). After an update a typed secret is kept only if the server still runs the same command or address and uses it in the same place.
- Agents pick up a new skill or MCP server in their next session. Claude Code asks before it uses a server from `.mcp.json`.

The same from a shell of the user the server runs as ([agent-cli.md](agent-cli.md#not-for-agents-plugins)):

```
ghostdev plugins                                  # installed, and the catalog
ghostdev plugins install https://git.example.com/me/plugin.git
ghostdev plugins enable my-plugin --project shop  # shows what it asks for, then asks
```

## The manifest

```json
{
  "manifestVersion": 1,
  "id": "my-plugin",
  "name": "My plugin",
  "version": "1.0.0",
  "description": "What it is for, in a sentence.",
  "author": "Me",
  "homepage": "https://example.com/my-plugin",
  "license": "MIT",
  "theme": {
    "colors": { "bg": "#0b1622", "accent": "#8fe3cf" },
    "terminal": { "background": "#0b1622", "green": "#6fd79d" }
  },
  "panel": { "title": "My panel", "page": "panel.html", "permissions": ["workspace", "storage", "notify"] },
  "skills": ["skills/release-notes"],
  "mcpServers": {
    "tickets": {
      "command": "npx",
      "args": ["-y", "tickets-mcp@1.2.3"],
      "env": { "TICKETS_TOKEN": "${TICKETS_TOKEN}" },
      "secrets": { "TICKETS_TOKEN": "Token of the ticket system" }
    },
    "docs": { "type": "http", "url": "https://mcp.example.com/v1", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }, "secrets": { "DOCS_TOKEN": "Token of the docs" } }
  }
}
```

`manifestVersion`, `id`, `name`, `version`, `description` and at least one of `theme`, `panel`, `skills` and `mcpServers` are required. It is read strictly: an unknown key, a control or invisible character, or a value of another shape refuses the plugin, with the field in the message.

- **`id`**: lowercase letters, numbers and `-`, up to 50. `version` is `1.2.3` or `1.2.3-beta.1`.
- **Paths** are relative, with `/`, and without hidden names, `..`, or names Windows does not allow.
- **`theme.colors`**: `bg`, `chrome`, `surface`, `surface-2`, `line`, `line-strong`, `text`, `text-2`, `text-3`, `accent`, `accent-hover`, `accent-ink`, `accent-text`, `ok`, `warn`, `danger`, `add`, `del`. **`theme.terminal`**: `background`, `foreground`, `cursor`, `cursorAccent`, `selectionBackground`, `selectionForeground`, and the 16 colours (`black` … `white`, `brightBlack` … `brightWhite`). Only `#rrggbb`. What is left out stays as it is. Themes are dark, and text must be readable on every surface, so that a theme cannot hide what a confirmation says.
- **`panel.page`**: one `.html` file with its script, styles and images inside (`data:` addresses). It cannot load anything else.
- **`skills`**: folders with a `SKILL.md`; the name of the folder is the name of the skill. Hidden files are left out.
- **`mcpServers`**: `command`, `args`, `env` for a program, or `type` (`http` or `sse`), `url`, `headers`. An address is `https`, except on this machine, and has no variable in its host. `secrets` names the variables the user is asked for; they may only be used in `env` or `headers`. A program that comes inside the plugin cannot be run: name one that is installed or that a package runner fetches, with its version.

Limits: manifest 64 KB, a file 1 MB, 200 files and 5 MB in all, 100 plugins.

## Messages of a panel

The page talks to the app over one message port and has no other way out. It says hello, and gets the port and the context:

```js
let port;
addEventListener('message', (event) => {
  if (event.source !== parent || event.data?.ghostdev !== 1 || port) return;
  port = event.ports[0];
  port.onmessage = ({ data }) => { /* an answer, or { event: 'context', context } */ };
  start(event.data.context);
});
parent.postMessage({ ghostdev: 1, type: 'hello' }, '*');
```

A request is `{ id, method, params }`; the answer is `{ id, result }` or `{ id, error: { code, message } }`.

| Method | Permission | |
|---|---|---|
| `context.get` | none | the context, see below |
| `storage.get` `{ key }` | `storage` | the value kept under `key`, or `null` |
| `storage.set` `{ key, value }` | `storage` | keeps plain data; `null` forgets it. 64 KB per plugin, in this browser |
| `notify` `{ text }` | `notify` | a short message with the plugin's name before it, one every two seconds |

The context is `{ lang, colors }`: the language (`en`, `es`, `pt`, `fr`) and the colours in use, by the names of `theme.colors`. With the permission `workspace` it also has `workspace`: `null`, or `{ id, name, branch, state, project: { id, name } }`. `{ event: 'context', context }` comes when any of it changes. Error codes: `permission`, `method`, `params`, `full`, `busy`, `failed`.

`plugins/examples/scratchpad` is a complete panel in one file.

## Threat model

A plugin is code and instructions by a third party. The user decides whether to trust it; ghostdev makes sure that the decision is about what will really be used, that nothing happens before it, and that a panel stays in its frame. **It does not judge whether a skill or an MCP server is harmless**, and nobody has reviewed or signed a plugin.

What is defended against, and how:

| Threat | Defence |
|---|---|
| Code that runs on installing | There are no install scripts, and nothing of a plugin is ever run by the server. Files are read and copied. |
| A git repository that runs something when cloned | A bare clone with no checkout, so no hooks, filters or links take part; hooks and templates are off, submodules are not fetched, and the files are read from git's object store. Addresses are `https`, `ssh` or `file` only (no `ext::`, no plain `http`, no option in the place of an address), and hold no password. |
| Paths that lead outside | Names are checked before use; symbolic links and submodules are refused, wherever they are; a folder must be inside the [allowed folders](SECURITY.md#allowed-folders). Only the files the manifest leads to are copied. |
| Saying yes to one thing and getting another | What is confirmed is the SHA-256 of all its files. It is checked again each time they are used, so files changed in the state directory are refused. An update is another digest, and another confirmation. |
| A manifest that misleads | Unknown keys, invisible and reordering characters are refused. What the dialog says is taken from the files themselves: scripts, tools a skill pre-approves, hooks, commands that run when it loads. |
| A panel that reaches the app, the API or your cookies | The frame is sandboxed without an origin of its own (`sandbox="allow-scripts"`), also by the header of the page, should it be opened by itself. It has no access to the document, the storage, the cookies or the API. |
| A panel that sends data away | `default-src 'none'` and `connect-src 'none'`: no requests, images, fonts, frames or forms. A page that navigates away is closed; the app's own policy stops the frame from going to another site. |
| A panel that asks for too much | Four methods, each checked against the permissions in the manifest. It never gets paths, terminal text, files or tokens. |
| A theme that hides a warning or loads something | Only `#rrggbb` values, with a minimum contrast. |
| Others changing plugins | Requests of agents (`X-Ghostdev-Agent`), of phones through the relay and, with the sign-in on, without a session are refused. Other machines cannot reach `/plugins`. The usual cross-site guards apply. |
| Secrets | They are not kept in ghostdev's state, and no answer has them. |

What is left:

- **An enabled skill or MCP server is as powerful as the agent.** An MCP server is a program that runs as your user, with your files and network. A package runner such as `npx` fetches code that ghostdev has not seen, and an unpinned version can change after you said yes.
- **Agents run as the same user as ghostdev.** Refusing them here is a guard on the workflow, not a barrier: an agent that may write files can edit `.mcp.json` itself.
- **A panel can draw anything inside its frame**, a false sign-in form among them. The line above it says whose page it is. It can also use the processor and take the keyboard while it is open.
- **WebRTC is not covered by a content policy** in today's browsers, so a hostile panel might find a way to send out what it knows: what you type in it and, with that permission, the names of workspaces and branches.
- **The author** shown is what the manifest says. Trust the address it came from instead.
- With **a web server of your own** that sets a `Content-Security-Policy`, see [reverse-proxy.md](reverse-proxy.md#panels-of-plugins).

## Not there

Light themes; skills and MCP servers for other agents than Claude Code; programs that come inside a plugin; plugins in a subfolder or on a chosen branch of a repository; plain `http` git addresses; panels on a phone through the relay or for workspaces of other machines; signatures, ratings or automatic updates.
