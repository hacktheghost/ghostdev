# Models and capabilities: Claude Code, Antigravity, Qwen Code

Where the values of `server/lib/model-facts.js` and the `features` of `server/lib/agents.js` come from. Checked on 2026-12-29; the matrix is in [agent-parity.md](../qa/agent-parity.md#models-and-what-they-can-do).

**live**: read from the CLI on a signed-in machine, without a prompt. **docs**: the vendor's documentation. **unknown**: found in neither, served as `null` and shown as not known.

## Asked live

| CLI | How | What it gives |
|---|---|---|
| Claude Code 2.1.358 | `claude -p --input-format stream-json --output-format stream-json …` with one `initialize` control request, the first message of its Agent SDK | 15 models besides "default": name, what an alias resolves to, thinking levels. Also the account, which is dropped. It takes 0.6 s and keeps no session. The message format is not documented as a public interface |
| Antigravity CLI 1.6.5 | `agy models` | 23 lines, `id<TAB>name`, one per model and thinking level. 2 s |
| Qwen Code 0.34.0 | `qwen --acp --safe-mode --chat-recording=false`: `initialize`, then `session/new` ([Agent Client Protocol](https://agentclientprotocol.com)) | 3 models of the sign-in in use (a Qwen subscription): id, name, context window, image input. 1.2 s, nothing written under `~/.qwen` |

A model that the CLI lists is marked `available: true`. That is the CLI's word: no model was started to check it. Claude Code can ask for usage credits before it starts Fable on some plans.

## From documentation

| Fact | Source |
|---|---|
| Claude: context, largest answer, image input, tool use, speed ("comparative latency"), API price | [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview) |
| Claude: aliases, thinking levels per model, `[1m]` for Opus and Sonnet 4.6 | [Claude Code, model configuration](https://code.claude.com/docs/en/model-config) |
| Gemini Neon, Carbon, Helium, Hydrogen: image input, function calling, API price | [Neon](https://aistudio.google.com/docs/models/gemini-4-neon), [Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon), [Helium](https://aistudio.google.com/docs/models/gemini-helium), [Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen) |
| Antigravity: 512K window of Neon and Helium, thinking levels, plans, the two groups of limits, the image tool | [Antigravity, models](https://antigravity.google/docs/models) |
| Qwen: largest answer, function calling, API price (Singapore) | [qwen4-max](https://www.alibabacloud.com/help/en/model-studio/qwen4-max), [qwen3.8-max](https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max), [qwen3.8-flash](https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash) |
| Qwen4-Max thinking levels | the same page, and [model providers](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/) |

Prices are those of each vendor's API. A subscription does not charge them: they only say how dear a model is next to the others.

### What the CLIs can do

| | Claude Code | Antigravity | Qwen Code |
|---|---|---|---|
| Paste an image | [interactive mode](https://code.claude.com/docs/en/interactive-mode) | unknown | [keyboard shortcuts](https://qwenlm.github.io/qwen-code-docs/en/users/reference/keyboard-shortcuts/) |
| MCP | `claude --help` | `agy --help` | `qwen --help` |
| Subagents | [tools reference](https://code.claude.com/docs/en/tools-reference), `Agent` | [CLI features](https://antigravity.google/docs/cli/features) | [commands](https://qwenlm.github.io/qwen-code-docs/en/users/features/commands/), `/agents` |
| Plan mode | `claude --help` | `agy --help` | `qwen --help` |
| Sandbox | [sandbox setup](https://code.claude.com/docs/en/sandbox-setup); not on native Windows | `agy --help` | `qwen --help` |
| Web search | tools reference, `WebSearch` | only its own list of tools, [antigravity-cli.md](antigravity-cli.md) | [web search](https://qwenlm.github.io/qwen-code-docs/en/developers/tools/web-search/), with a Plus or Pro plan or a DashScope key |
| Image generation | no such tool in the tools reference | Antigravity, models ("generative image tool"), and its own list of tools | `docs/features/image-generation.md` in its package: needs an image model set up first |
| `/model` keeps the choice | model configuration | its picker | `docs/configuration/model-providers.md` in its package |

## Unknown

- The window of Carbon, Hydrogen, the Orchestrator and the Claude models **inside Antigravity**, and the largest answer of any model there. The API of the same Gemini models says 1,048,576 and 65,536.
- The window of Opus 4.6 and Sonnet 4.6 in Claude Code without `[1m]`.
- The thinking levels of `qwen3.8-max` and `qwen3.8-flash`. Qwen's documentation says that the ladder of the first ends at `xhigh`, not where it begins.
- Whether the Qwen models share one limit, and how large it is.
- How fast the Gemini and Qwen models are next to each other: neither vendor ranks them.
- Everything in the table above for the other agents.
