# Model providers

A model provider sells a model by the token and speaks the API of Anthropic or of OpenAI. ghostdev keeps its key, runs an agent CLI you already have with its models, and counts what that costs. DeepSeek is the first; the catalog also has Kimi, Z.ai, OpenRouter, Ollama, LM Studio and a form for any other.

**What was tested.** Everything here was run against a stand-in provider on this machine, with stand-in CLIs, and the environment also with Claude Code 2.1.358 and Qwen Code 0.34.0 against that stand-in. No real provider was ever called: nobody has yet seen DeepSeek answer through ghostdev. The addresses, models and prices are what each provider's documentation said on 2026-12-30. **Test connection** is the first real request, and you press it.

## Adding DeepSeek

You need an account with some balance at [platform.deepseek.com](https://platform.deepseek.com/) and a key from [its API keys page](https://platform.deepseek.com/api_keys). The chat on DeepSeek's site is free; the API is not. Claude Code (or Qwen Code) has to be installed; no Claude subscription is needed for it.

1. Open **Settings > Model providers** and press **Add a provider**, then **DeepSeek**. **Settings > Agents > Accounts** has a link to the same place.
2. Paste the key in **API key**, look at the two caps, and press **Save and continue**.
3. Press **Test connection**: one short message is sent, and you see the answer, how long it took and what it cost.

DeepSeek is then in every list of agents: a new workspace, a session without one (the **+** of **Sessions** in the sidebar, then **DeepSeek…**), a member of a crew, an automation. In a terminal of ghostdev that is open already:

```bash
ghostdev agent start deepseek                 # --mode auto, --model deepseek-v4-pro
```

It starts there with the provider's address, key and caps, and the terminal becomes a session of that agent under **Sessions**. The key is not typed, shown or part of any command. Typing `claude` yourself starts Claude Code with your own account, not DeepSeek.

To add the provider from a terminal instead of the settings:

```bash
ghostdev providers add deepseek --file ./key.txt     # or: pass show deepseek | ghostdev providers add deepseek
ghostdev providers test deepseek
```

The key is never an argument of a command, where every program on the machine could read it.

## What it costs

DeepSeek, USD per million tokens, read on 2026-12-30 at [its pricing page](https://api-docs.deepseek.com/quick_start/pricing):

| Model | Input, cached | Input, new | Output | Images | Context |
|---|---|---|---|---|---|
| `deepseek-flash` | 0.006 | 0.30 | 1.20 | yes | 1M |
| `deepseek-v4-pro` | 0.044 | 1.32 | 3.96 | no | 1M |

That is the peak price: 01:00 to 04:00 and 06:00 to 10:00 UTC, Monday to Friday. At any other time it is half. Prices change: edit them in the provider's form, under **Models and prices**.

Of the other presets only Z.ai's prices could be read ([its page](https://docs.z.ai/guides/overview/pricing)). Kimi's page showed no numbers, and OpenRouter has one price per model. Without a price ghostdev counts tokens but not money, **so a cap in money cannot stop anything**; it says so and asks you to write the prices.

## Billing and usage

**Billing and usage** on the provider's card, or in its meter in the top bar.

| Number | Who says it |
|---|---|
| Balance, topped up and granted, with its currency and when it was read | the provider (`/user/balance` for DeepSeek) |
| Tokens, requests and cost, per day, model, workspace, crew mission and session | ghostdev |
| "About N days" | ghostdev: the balance divided by your average of the last seven days, or since the first use if that is less |

DeepSeek documents no address that tells the use per day, so ghostdev counts it: it reads the tokens that each CLI writes down for every answer and multiplies them by the prices above, at the hour of each answer. **It is an estimate, and the provider's bill is the one that counts.** They can differ because:

- the same key used outside ghostdev is not seen;
- a CLI may make small requests that it does not write down one by one. For Claude Code the difference with the total it keeps is added when the session ends;
- Chinese public holidays are off-peak at DeepSeek and ghostdev does not know them, so it may say too much;
- a price or a peak hour that changed since it was read.

Days are those of the server's clock. The balance is never guessed: when it cannot be read, the last one stays with its age, and the reason is shown. **Export CSV** has a row per day, model and session. Removing a provider deletes its history too, so export it first.

You are told in the inbox, and on Telegram if notifications are on, when the balance falls to the amount you set, at 80% of a cap, and at a cap.

## Caps

A cap a day (2 USD to begin with) and a month (30 USD). At the cap **no new session starts** on that provider: a workspace, a crew member and an automation are refused with the reason and the time it opens again. Sessions that are already running go on, and can pass the cap: a cap is not a limit at the provider. For a hard limit, top up only what you accept to lose. Crew leads are told at 80% and at the cap, and their briefing names the provider for bulk work only while it is under its cap.

**Scheduled automations wait for the off-peak price** is off to begin with. With it, one that falls in a peak hour starts when the lower price does: four hours later at most with DeepSeek's hours. One started by hand does not wait.

## Which CLI runs it

| | Claude Code | Qwen Code |
|---|---|---|
| API it uses | Anthropic-compatible | OpenAI-compatible |
| State, permission requests, chat, resume | as Claude Code itself | as Qwen Code itself |
| Spending | after every answer | about once a minute |

Claude Code is used when it is installed; change it in the provider's form. opencode is not offered: it takes a provider from a configuration file, and its use cannot be read back.

### What is kept apart

A session of a provider has a folder of its own, `~/.ghostdev/providers/<id>/<cli>`, as `CLAUDE_CONFIG_DIR` or `QWEN_HOME`. So it does not use, change or spend your Claude sign-in: not its credentials, its limits, its default model, its history or its connectors. ghostdev also empties `ANTHROPIC_API_KEY`, the OAuth token and the Bedrock, Vertex and Foundry switches for it, turns off Claude Code's non-essential traffic to Anthropic, and leaves its limits out of the Claude meter. No other session gets the provider's variables.

The other side of that: your own `~/.claude` (its `CLAUDE.md`, skills, MCP servers and settings) does not apply there. A project's does, and so do the servers of the [MCP hub](mcp-hub.md).

## Permission modes

| Chosen | Claude Code on a provider | Qwen Code |
|---|---|---|
| Ask before editing (`manual`) | `manual` | `default` |
| Edit without asking (`auto`) | **`acceptEdits`**, not auto mode | `auto-edit` |
| Skip all permission checks (`yolo`) | the same, after you accept it once | `yolo` |

**Auto mode needs a Claude model.** Before a command, Claude Code's auto mode asks a model whether it is safe. On another service those requests go to that service and are paid with your key, and Claude Code **stops sending them on February 16, 2027 at 18:00 UTC**. After that, what they allowed is asked for, or denied where nobody can be asked. The free check that replaces them needs a Claude model and a service that passes the `anthropic-beta` header, the `safeguards` field and its results through ([Claude Code's page](https://code.claude.com/docs/en/auto-mode-classifier-billing), read on 2026-12-31).

So `auto` on a provider is accept edits: edits go ahead, and commands that change something ask you. It is what the mode is called in the interface, what it already is in Qwen Code, and it behaves the same before and after that date. ghostdev also starts those sessions with Claude Code's own setting `permissions.disableAutoMode`, so neither Shift+Tab nor an answer to a dialog leads into auto mode. The interface says so beside the mode, and in **What does not work with it**. A crew member that has to run commands with nobody there needs an agent with a Claude account, or `yolo` in a place where that is acceptable.

The catalog can mark a preset as passing the check through (`serverChecks`); then, with only Claude models in its list, `auto` is auto mode again. None is marked: DeepSeek documents that it ignores the header, and the pages of the others do not say.

Sessions that were already running in auto mode when ghostdev was updated stay in it until they are started again. Their safety requests are in the bill of ghostdev only once the session ends, because Claude Code writes them in its totals and not in the conversation (seen with 2.1.358 against a stand-in).

**`yolo`:** Claude Code asks once, in the provider's folder, to accept the mode that runs without permission. ghostdev does not accept it for you: the first session waits, and shows that it needs you.

### Notices that stop the CLI

Sometimes a CLI stops at a notice until a key is pressed: new terms, a warning, a change of billing. No hook reports it. ghostdev looks at the screen of a working Claude Code session every five seconds, and of the other CLIs when they stand still. When it finds one, the session **needs you**, with the words of the notice in its details, in the chat view and in the inbox.

Who answers:

| | A notice that ghostdev knows | Any other notice or acceptance |
|---|---|---|
| A session you started | you | you |
| A provider's agent in a crew, a company or an automation | ghostdev presses Enter and tells you in the inbox | you |

A notice is known when a person read it in full and "continue" changes nothing. The list is `KNOWN` in `server/lib/blocking-notice.js`. It has one entry, the notice about auto mode, and it holds only until the date above. ghostdev presses Enter twice at most, and after that it waits for you. It compares the words that say what happens, so a notice with other consequences is not a known one. **Test the connection** starts no CLI and cannot stop at a notice.

## What DeepSeek's endpoint leaves out

From [its compatibility page](https://api-docs.deepseek.com/guides/anthropic_api). The list of agents shows it too, under **What does not work with it**.

| Feature | What happens |
|---|---|
| Images | `deepseek-flash` sees them, also in tool results. `deepseek-v4-pro` gets the text `[Unsupported Image]` instead |
| MCP servers in the request (`mcp_servers`) | ignored. MCP servers that the CLI itself runs are ordinary tools and work |
| Cache marks (`cache_control`) | ignored: it caches on its own |
| Forcing a tool (`tool_choice` `any` or `tool`) | can fail while the model thinks |
| `budget_tokens`, `top_k`, `container`, `service_tier`, most beta headers | ignored |
| Names of Claude models | `claude-opus*` is answered, and billed, as V4 Pro; any other `claude*` as Flash; other unknown names are an error |
| Web search in Claude Code | DeepSeek says that the searches are free and the tokens to summarise them are not |

For the other presets nobody checked this list; the interface says so.

## Presets

| Preset | Addresses | Models and prices | Balance |
|---|---|---|---|
| DeepSeek | documentation | documentation | yes |
| Kimi | documentation | one model, no price | yes, format from its documentation |
| Z.ai | documentation; no OpenAI address | two models, with prices | no |
| OpenRouter | documentation; it only vouches for Anthropic's models in Claude Code | two models, no price | needs a management key |
| Ollama, LM Studio | documentation, `localhost` | you name the model; free | no |
| Other | you write them | you write them | no |

None was run against the real service. An address must be `https://`, except on this machine or a private network. If you move a provider to another host, its key has to be typed again.

## Privacy

**Your prompts, and the code the agent reads, go to that provider's servers.** For DeepSeek, its [privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html) (updated 2026-02-10) says that it stores personal data in the People's Republic of China, that input may be used to train its models and that there is a way to opt out. It does not say clearly whether the API is covered. Do not use it for code that may not leave your company. With Ollama and LM Studio nothing leaves the machine they run on.

## The key

It is in `~/.ghostdev/secrets/provider-<id>.json`, readable only by your user, and reaches a session through a file with the same permissions. The page, the API, the log and the events only ever have its last four characters. See [SECURITY.md](SECURITY.md#keys-of-model-providers).

## Windows

The same files and arguments are used with the session host, which starts the program without a shell. That path was run on Linux, and the argument rules of `cmd.exe` are covered by unit tests. **It was not run on Windows**, with PowerShell, cmd or Git Bash.
