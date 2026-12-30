# Artifacts: pages and documents made by agents

An agent publishes a report, a mock-up, a chart or a small site. You read it in ghostdev, say what should change, and can give somebody else a link to it.

## In the app

The **Artifacts** panel lists what the agents of the workspace have published, the newest first. A new version is marked **New** until you look at it, and arrives as a notice in the inbox.

Open one to see the page itself, with:

- **its versions.** Every publish of the same file or folder is a new version. The older ones stay in the list and open like the newest;
- **a browser tab**, a **larger view** next to the terminal, and **download** (the file, or a `.zip` of a folder);
- **comments.** What you write goes to the agent together with the version you were looking at. ghostdev types one line into the session that published it, as soon as that session is free, and the agent reads the comments with a command. Each says whether the agent has read it. If no session is free within an hour nothing is typed; the comment stays, and the agent sees it with its next `artifact` command;
- **share by link**, described [below](#share-links);
- **delete**, with every version, comment and link. The files in the workspace stay.

The panel is not offered for workspaces of [other machines](machines.md); open that machine's own ghostdev.

## For agents

```sh
ghostdev artifact publish report.md                       # Markdown
ghostdev artifact publish mockup/ --title "Shop mock-up"  # a folder with index.html
ghostdev artifact publish chart.png
ghostdev artifact list
ghostdev artifact show <id>
ghostdev artifact comments <id>                           # what the user said; marks it read
ghostdev artifact remove <id>
```

- HTML, Markdown, plain text, pictures (PNG, JPEG, GIF, WebP, AVIF, SVG), or a folder with an `index.html`.
- **The same path is the same artifact**: publishing it again makes version 2. `--id` puts another path into an existing artifact. Publishing without a change makes no version.
- **A page must bring everything it uses.** Scripts, styles, fonts and pictures go inside the file or next to it in the folder, with relative addresses. Nothing loads from another site, and a script cannot make requests: put the data into the page or a script file.
- An agent reaches the artifacts of its own workspace only.
- Hidden files, links and `node_modules` are left out of a folder, and the command says how many. A hidden file such as `.env` is refused.

In Claude Code, `artifact list`, `show` and `comments` run without a permission prompt. `publish` and `remove` follow the session's permission mode.

## Limits

| Variable | Default | |
|---|---|---|
| `GHOSTDEV_ARTIFACT_MAX_MB` | `25` | One version |
| `GHOSTDEV_ARTIFACT_MAX_FILES` | `500` | Files in one version |
| `GHOSTDEV_ARTIFACT_VERSIONS` | `20` | Versions kept. The oldest goes first; one that a working link shows is kept |
| `GHOSTDEV_ARTIFACT_MAX` | `100` | Artifacts per workspace |
| `GHOSTDEV_ARTIFACT_TOTAL_MB` | `500` | All versions of a workspace |
| `GHOSTDEV_ARTIFACT_LINKS` | | `off`: no share links, whatever the app says |

Markdown and text: 1 MB. A comment: 4,000 characters, 200 per artifact. Links: 10 working ones per artifact.

The copies are in `<state>/artifacts/`, apart from the work tree: changing or deleting the file there changes nothing here. Deleting a workspace deletes its artifacts; archiving it keeps them.

## Share links

**Off until you turn them on**, in the dialog behind **Share by link**. A link opens a page of this server to people who have not signed in, and that should be somebody's decision. Turning them off stops every link at once.

A link:

- has 32 random bytes in its address and is read-only;
- shows one version, or always the newest one if you choose so. **With "always the newest", what an agent publishes later is public without another question**;
- works for 1, 7 (the default) or 30 days, or until you withdraw it;
- shows the page and nothing else: no comments, no other versions, no name of the workspace, no app.

An address that is wrong, expired or withdrawn gets one and the same "there is nothing here" page.

A link reaches as far as the server does. On `localhost` it works on that computer only, and the dialog says so. The address uses `GHOSTDEV_PUBLIC_ORIGIN` if it is set, else the one you have the app open at.

Behind a proxy with **its own** login, the visitor meets that login first. To let links through, exempt exactly `/api/artifacts/page/`, nothing wider. The nginx site ghostdev installs already does, for its basic auth.

**After an upgrade, run the installer again** if nginx serves ghostdev. An older site puts its own policy on these pages: they show, but scripts in HTML pages do not run, and basic auth stands before share links.

## How a page is kept apart

An agent wrote the page, perhaps after reading something hostile, so it is treated like the page of a stranger.

Every answer carries `Content-Security-Policy: sandbox` without `allow-same-origin`, and the app's frame has the matching `sandbox` attribute. The browser then gives the page an origin of its own, although its address is on ghostdev's server. It has no cookies or storage of ghostdev, cannot touch the app around it, and what it requests counts as cross-site, which the API refuses. The rest of the policy (`default-src 'none'`, `connect-src 'none'`, `form-action 'none'`) keeps it from loading from or sending to other sites.

The alternative was the [preview proxy](workspaces.md), which has a separate origin. It is off by default and needs a second port or host name, so artifacts would not have worked in most installs, and share links would have needed that name to be public. The header holds wherever the page is opened, also in a tab of its own or through a link.

Markdown is turned into HTML on the server by a small renderer that escapes everything: HTML inside Markdown appears as text, and only `http`, `https` and `mailto` links work. These pages, text and pictures run no script at all.

Sandboxed pages send no cookies, not even for their own pictures. So the app opens a page through an address with a secret, made for your sign-in, that ends with it and after 12 hours at most. That is the same single route share links use, and the only one open without a session. See [SECURITY.md](SECURITY.md#artifacts) for what is left.

## Not covered

- Links to other sites inside an agent's **HTML** page do not open: it may not open tabs. In Markdown they do.
- Sound and video play from the start; jumping ahead may not work, because parts of a file are not served.
- One comment thread per artifact. Comments are not attached to a place on the page, and people with a link cannot comment.
- Seen working with a stand-in agent in desktop Chromium. Not run: real agents, Safari, Firefox, phones, the desktop applications, nginx with the new rules, Windows, and pages through the [relay](remote-access.md).
