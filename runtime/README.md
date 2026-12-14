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
| `claude/` | 1,764 lines | 9 | 47 |
| `agentscope/` | 1,445 lines | 11 | 77 |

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

## Full verification

From the repository root:

    make runtime-test claude-test        # JavaScript hosts
    make AS_PYTHON=python agentscope-test # Python host

Or all of it:

    make runtime-verify    # assembly assertion + real-kernel smoke + unit tests (needs the DSH app)
    make claude-verify     # install + tests + demo
