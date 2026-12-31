# Privacy

> **DRAFT. Not published and not in force.** Written from what the software does, for a lawyer to complete. It lacks the publisher's legal details, the law that applies, the legal basis, the rights of the people concerned and how to use them. ghostdev shows no link to it until [the publisher file](../publisher.md) says that it is published.

<!-- publisher:privacy -->
- Publisher: ghostdev
- Status: draft, not published
<!-- /publisher -->

## In short

ghostdev runs on your computer or your server. It has no account, no analytics and no crash reports, and it sends nothing to its publisher. Some features talk to other companies' services; this page names them all, with how to turn each one off. The code behind each sentence is listed in [data-flows.md](data-flows.md).

## What stays with you

Your projects, workspaces, tasks, messages, activity, checkpoints, files given to agents, artifacts, database connections, stored keys, the use and cost of model providers, the plans of companies of agents and the readings of the resource guard are kept on the machine that runs ghostdev, in the folder `~/.ghostdev` unless you chose another. Preferences and unsent texts are kept in your browser. Deleting the folder and the browser's data for the site deletes them.

## What goes out by itself

- **Your public address.** To show it, a server install (not the desktop application) asks `api.ipify.org`, which sees the address the question comes from. Off with `GHOSTDEV_SHOW_PUBLIC_IP=false`.
- **New versions of the desktop application.** Once a day it reads a public file on GitHub. GitHub sees your address. Off in Settings, About.
- **New versions of the agents you have installed**, and on Windows of PowerShell and Git. Once a day ghostdev asks the public npm registry, GitHub or the vendor for each by name, and downloads the new version of what it installed for you. Off per program or for all in Settings, Agents, or with `GHOSTDEV_AGENT_UPDATES=off`.
- **Usage limits, models and sign-in state of your agents.** ghostdev runs the agent's own program, which asks its provider with your account. No prompt is sent. Limits are turned off with `GHOSTDEV_CODEX_USAGE=off`, `GHOSTDEV_ANTIGRAVITY_USAGE=off` and `GHOSTDEV_QWEN_USAGE=off`, models with `GHOSTDEV_AGENT_MODELS=off`. The sign-in state is asked when you look at the accounts and has no switch of its own.
- **The balance of a model provider** whose key you saved is asked from that provider, every 15 minutes while a page is open. It stops when you remove the provider or its key.

## What goes out when you use a feature

- **Agents.** An agent sends your prompts, and what it reads and runs, to the company that provides it, under your agreement with that company. ghostdev does not limit this.
- **Model providers** you add (DeepSeek, Kimi, Z.ai, OpenRouter or another) receive the prompts of their sessions and the code the agent reads. Each has its own terms: where it keeps the data and whether it trains on it is between you and that company, and some keep it in another country. With Ollama or LM Studio on your own machine nothing leaves it.
- **MCP servers** you add receive what an agent writes in a call, and the keys you gave for that server.
- **Companies of agents** start agents on a rhythm, once you have started them. What those agents send is the same as above.
- **Commit messages written for you** send the staged changes to the provider of the command that writes them, Claude Code unless you set another.
- **Git, pull requests and issues** talk to the servers of your repositories with your credentials.
- **Installing agents, plugins or files from an address** contacts the address concerned.
- **The agent browser** contacts the sites its list allows.
- **Dictation and spoken replies** are your browser's. Many browsers send the audio to their vendor. ghostdev receives only the text.
- **Databases** you connect receive your statements.

## What goes out when you set it up

These are off until you turn them on.

- **Push notifications** pass through the push service of your browser's vendor, encrypted: it sees that there was a message, not what it says.
- **Telegram** receives, and can read, what the bot sends: replies, parts of screens, files, reports and warnings.
- **Remote access** passes through a relay that you host, encrypted from end to end.
- **Share links** show one artifact to whoever has the link.
- **People and machines you add** see what you allow them.

## Support

Nothing is sent when you report a problem. ghostdev prepares a text with versions and the kind of system, shows it, and you decide whether to send it.

## To be completed before publication

- Who is responsible, with address and contact.
- The law that applies, the legal basis, and the rights of the people concerned.
- How long the publisher keeps what it receives in support requests and on its website.
- Whether the services named above need an agreement or a notice of their own.
- The date it comes into force and how changes are announced.
