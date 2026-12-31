# Documentation

In the order a newcomer needs it. The [README](../README.md) has the quick start.

## 1. Begin

| | |
|---|---|
| [Using ghostdev](using.md) | The words, the first workspace, shortcuts, common settings |
| [Workspaces](workspaces.md) | Projects, worktrees, layouts, changes, comparing agents, the task board, automations, preview |
| [Security](SECURITY.md) | What is protected, what is not. Read it before you let agents work unattended |
| [Status](status.md) | What has been tried of each feature, and what has not |
| [Handover](handover.md) | What is open, in order, and how each item is known to be finished |
| [Support](SUPPORT.md) | When something is wrong |

## 2. Install and run

| | |
|---|---|
| [Configuration](configuration.md) | Every variable and installer option, the built-in sign-in |
| [Reverse proxy](reverse-proxy.md) | HTTPS, a login in front, identity proxies |
| [Desktop application](../desktop/README.md) | Windows and Linux: what it does, building it |
| [Desktop updates](desktop-updates.md) | Updating in place, the update server, signing keys, releases |
| [Agents and tools installed by ghostdev](software.md) | Installing and updating the agent CLIs, PowerShell 7 and Git |
| [Upgrading from 2.0](upgrading-v2-to-v3.md), [from 1.x](upgrading.md) | |
| [After a restart](resume.md) | Resuming sessions, and agents put to sleep |
| [Host stats](host-stats.md) | Processor, memory and disk in the top bar |

## 3. Work with agents

| | |
|---|---|
| [Session states](claude-status.md) | How ghostdev knows that an agent works, waits or has finished |
| [Accounts and usage limits](accounts.md) | Several accounts, how much is left |
| [Installing and updating agents](agent-updates.md) | |
| [Chat view](chat.md) | A session as a conversation |
| [Giving files to agents](files-drop.md) | Drop, paste, and agents that ask for one |
| [Handing work over](handoff.md) | Another agent goes on, or reviews |
| [Checks, checkpoints, timeline](checks-and-history.md) | When work is done, and the way back |
| [Pull requests and issues](pull-requests-and-issues.md) | |
| [Artifacts](artifacts.md) | Pages and documents that agents publish |
| [Agent browser](agent-browser.md) | A real browser that agents use while you watch |
| [Database panel](database-panel.md) | |
| [Files](file-explorer.md), [search and conflicts](search.md) | |
| [Dictation](dictation.md), [Ghost, the assistant](assistant.md) | |

## 4. Teams of agents

| | |
|---|---|
| [Crews](crews.md) | A lead, roles, missions |
| [Companies](companies.md) | Standing objectives, plans you approve, budgets |
| [Automations started from outside](automation-triggers.md) | GitHub events and webhooks |
| [Resource guard](machine-guard.md) | So that many agents do not bring the machine down |

## 5. Extend and connect

| | |
|---|---|
| [Model providers](providers.md) | DeepSeek, OpenRouter, local models and others, with cost and caps |
| [MCP hub](mcp-hub.md) | One list of MCP servers for all agents |
| [Harness manager](harness.md) | The configuration of Claude Code: memory, rules, skills, hooks |
| [Plugins](plugins.md) | Themes, panels, skills. [Examples](../plugins/examples/) |
| [On a phone](mobile.md), [notifications](push.md), [remote access](remote-access.md), [Telegram](telegram-bridge.md) | |
| [Several machines](machines.md), [other people](sharing.md) | |
| [The `ghostdev` command](agent-cli.md) | What agents and scripts can do |
| [HTTP API](api.md) | |

## 6. Change ghostdev

| | |
|---|---|
| [Contributing](../CONTRIBUTING.md), [architecture](../ARCHITECTURE.md), [roadmap](../ROADMAP.md), [releasing](releasing.md) | Start here |
| Decisions | [Desktop application](adr/0001-desktop-app.md), [relay](adr/0002-remote-access-relay.md), [machines](adr/0003-machines.md), and the [plan of the desktop application](desktop-plan.md) |
| Design | [Brand](design/brand.md), [chat view](design/chat-view.md), [desktop surfaces](design/desktop-surfaces.md), [scopes of the sidebar](design/scopes.md), [pull requests](design/pull-requests-and-issues.md), [where things are](design/ia-audit.md), [a critique](design/ui-critique.md), [pictures](design/art-sources.md) and [the ones missing](design/art-gaps.md) |
| Quality | [Looking at the interface](qa/README.md), [intermittent tests](qa/flaky-tests.md), [the tests on Windows](qa/windows-server-tests.md), [parity of the agents](qa/agent-parity.md), [terminal size](qa/terminal-resize.md), [session host](qa/host-stack-e2e.md) |
| Walks through the interface | [3.0](qa/ui-smoke-v3.md), [brand](qa/ui-review-brand.md), [assistant](qa/assistant.md), [automations](qa/automation-triggers.md), [dictation](qa/dictation.md), [editor tools](qa/editor-tools.md), [preview](qa/preview-browser.md), [element picker](qa/preview-pick.md), [crews on a phone](qa/phone-crews-tabs.md) |
| Security reviews | [Audit of 3.0](security/audit-v3.md), [review of 2026-12-29](review/2026-12-29-security-review.md), [Windows](review/phase1-windows-review.md) |
| Research, dated | [Agent CLIs](research/agent-clis.md), [signing in](research/agent-auth.md), [installing](research/agent-install.md), [models](research/model-capabilities.md), [Antigravity](research/antigravity-cli.md), [Qwen Code usage](research/qwen-usage.md), [comparison with others](research/competitive-matrix.md) |

## 7. Legal

| | |
|---|---|
| [What leaves your machine](legal/data-flows.md) | Every request, what it carries, how to turn it off |
| [Terms](legal/terms.md), [privacy](legal/privacy.md) | Drafts, not in force |
| [Who publishes ghostdev](publisher.md), [marks of others](brand-assets.md), [licences of what it carries](../server/data/NOTICES.txt) | |
