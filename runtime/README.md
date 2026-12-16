# runtime

**English** | [中文](README.zh-CN.md)

Host adapters for the CEP SDK. One directory per agent host:

| Directory | Host | Language |
| --- | --- | --- |
| [`dsh/`](dsh/) | DeepSeek Harness (a Cordis plugin bundle) | JavaScript |
| [`claude/`](claude/) | Claude Agent SDK (`query()` options) | JavaScript |
| [`agentscope/`](agentscope/) | AgentScope 2.0.13 (Toolkit and permission model) | Python |

## What an adapter is for

The SDK turns a `Profile` into a `MountPlan`: which MCP servers to start, which tools to allow, what system prompt to inject, which arguments to pre-fill. That part is host-neutral and lives in [`../sdk/`](../sdk/).

A `MountPlan` is not something a host can use directly. Each host has its own way to register tools, its own permission model, and its own idea of a system prompt. An adapter translates the plan into those APIs and does nothing else.

    Profile  --SDK-->  MountPlan  --adapter-->  host API calls

The three hosts do genuinely different things with the same plan:

| | DSH | Claude Agent SDK | AgentScope |
| --- | --- | --- | --- |
| MCP servers | `ctx.tools.register` | `options.mcpServers` | `MCPClient` |
| Tool allowlist | `restrict({ allow })` | `allowedTools` + `canUseTool` | `PermissionContext` rules |
| System prompt | `ctx.systemPrompt.section` per section | one `systemPrompt` string | one composed string |
| Turn segment | `agent/pre-step` hook | inside the prompt | inside the prompt |
| Argument rewrite | at execute time | `canUseTool` → `updatedInput` | tool middleware |

That table is the reason adapters exist at all: five concepts, three incompatible surfaces, and no way to write one of them for all three hosts.

## Sizes

Measured with `wc -l` over each host's source directory:

| Host | Source | Files | Tests |
| --- | --- | --- | --- |
| `dsh/` | 3,241 lines | 9 | 113 |
| `claude/` | 1,822 lines | 9 | 54 |
| `agentscope/` | 1,499 lines | 11 | 84 |

AgentScope is smallest because it is the third one written: by then the shared behaviour — allowlist gating, argument views, tool result text, scene resolution — was already in the SDK. What remains per host is host wiring, which cannot be shared.

## What adapters must not do

**Do not read `Profile` fields.** A `Profile` has `stable_sections`, `channel_config`, `argument_defaults`, `intent_rules`. None of those names should appear in an adapter. Reading them there means every host re-derives the same semantics and they will drift. Each adapter imports one SDK entry (`src/sdk.js` for the JavaScript hosts, `cep_sdk_py` for Python) and gets everything through the `MountPlan`.

Two exceptions are recorded rather than hidden: the DSH scene resolver keeps one `profile.intent_rules` read because scene resolution lives in the SDK but the *call* is host-scoped, and the ledger needs each tool's `constraints`/`authz` which the plan does not carry. Both are listed in [`../sdk/spec/DECISIONS.md`](../sdk/spec/DECISIONS.md).

**Do not fetch business data.** An adapter starts the tools the plan names. It never calls a Provider for data itself. That is the point of the split: the agent decides what to look up.

**Do not hold CEP credentials for tool calls.** The `mcp` and `cli` channels connect to Providers directly, without CEP credentials. Only the `http` debug channel goes through CEP, and only because it is a debugging path.

## Environment boundaries

Not every target runs everywhere:

| Target | Needs | CI |
| --- | --- | --- |
| `make runtime-test` / `claude-test` / `agentscope-test` | nothing beyond Node / Python | runs |
| `make runtime-check` / `claude-demo` | a real CEP service | starts one |
| `make runtime-smoke` | the DSH desktop application installed | skipped |
| `make claude-demo` reaching a real model | Anthropic credentials | not available |

`make runtime-smoke` starts a real DSH profile and does a real JSON-RPC handshake. It needs the Electron app, so CI skips it and says so in the log rather than silently omitting it.

## Per-host documentation

Each directory has its own English and Chinese README with install steps, how to run it, what success looks like, code structure, and the host-specific pitfalls:

- [`dsh/README.md`](dsh/README.md) — DSH bundle, isolated profile install, decoupling check
- [`claude/README.md`](claude/README.md) — credential boundary, four-layer permission model, Skill/CLI channels
- [`agentscope/README.md`](agentscope/README.md) — AgentScope 2.0.13 API differences, scripted-model demo

## Multi-turn conversation (interacting after the run starts)

"The user can send several messages" is true on all three hosts. "The model can see what was said
in the previous turn" is not the same thing, and only the second layer is a real conversation:

| Capability | DSH | Claude | AgentScope |
| --- | --- | --- | --- |
| User keeps sending messages | another `session/prompt` on the same `sessionId` | caller loops on `runTurn()` | caller loops on `agent.reply()` |
| Model sees the previous turn | host keeps session history | `resume` carries the previous `session_id` | `keep_history=True` reuses the same Agent |
| Definitions survive turns | turn section injected every turn | system prompt carries the three definition keys | system prompt carries the three definition keys |

All three already had the third layer (definitions are scene-level constants baked into the system
prompt, not derived from the previous text). What was missing is the second: Claude started a new
session every turn and AgentScope built a fresh `AgentState` every turn, so "what about the
improvement plan?" was answered correctly (definitions were there) while "how was that 3.2 days
calculated?" could not be (history was not).

Both fixes are small and neither touches the SDK: Claude remembers the `session_id` and passes it
back as `resume` (cleared on a scene switch); AgentScope gets a `keep_history` switch that reuses
the Agent and its `AgentState.context` (invalidated on a scene switch and on `close()`). DSH was
already a first-class path and is locked by the six cases in `test/turn-profile-memory.test.mjs`.

Each host has a chat entry point (all need `make api` running and credentials for the host/model):

| Command | Host | Before starting |
| --- | --- | --- |
| `make dsh-chat` | DSH (Cordis plugin / JSON-RPC) | run `make runtime-install` first; DSH model credentials (e.g. `DEEPSEEK_API_KEY`) |
| `make claude-chat` | Claude Agent SDK | `ANTHROPIC_API_KEY` (or a compatible gateway) |
| `make agentscope-chat` | AgentScope 2.0.13 | `AS_PYTHON` pointing at a venv with agentscope; one of `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` |

All three support multi-turn: the next turn sees what the previous one said. Commands: `/help`,
`/new` (new session), `/exit`. Their output format is the same: the header is
`CEP Runtime · 交互模式` followed by `宿主=...`, the mount line is
`已挂载：profile=...，工具=N 个`, answers start with `助手> `, each turn ends with
`（第 N 轮 · 用时 Xms）`, and failures print `本轮失败：...`. See each host README's
"Interactive chat" section.

**None of the three hosts can yet have the model ask the user a question mid-run**:
`AskUserQuestion` is in the default deny list, DSH's `ask_user_question` tool is not installed by
this profile, and AgentScope's permission mode is `DONT_ASK`. That is a separate switch from
multi-turn conversation.

## Full verification

From the repository root:

    make runtime-test claude-test        # JavaScript hosts
    make AS_PYTHON=python agentscope-test # Python host

Or all of it:

    make runtime-verify    # assembly assertion + real-kernel smoke + unit tests (needs the DSH app)
    make claude-verify     # install + tests + demo
