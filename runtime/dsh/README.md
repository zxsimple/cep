# runtime/dsh

**English** | [中文](README.zh-CN.md)

The DSH host adapter: package `@cep/cep-runtime`, a Cordis plugin bundle on top of `@deepseek-ai/dsh-base`.

It mounts one plugin, `cep-context`, which fetches a Profile once at mount time and then serves stable sections, the tool set, the turn segment, scene resolution and the ledger locally. After mount it makes zero context requests back to CEP.

## What it wires

Three points, and nothing else:

| Point | Host API | Consumes |
| --- | --- | --- |
| System prompt | `ctx.systemPrompt.section({ name, order, text })`, one call per section | `MountPlan.stableSections` and Skill bodies |
| Tool set | `ctx.tools.register(...)` plus `agent.ctx.tools.restrict({ allow })` in `agent/created` | `MountPlan.allowedTools` |
| Turn segment | `agent/pre-step` hook with `prepend: true` | `MountPlan` and the current Profile, rendered locally |

Everything host-independent — reading the Profile, translating channels, merging arguments, deriving the allowlist, writing the ledger, scene resolution — comes from `../sdk/cep-sdk-ts/` through a single entry, `src/sdk.js`.

## Install and run

The runtime keeps its own isolated DSH home (`.cep-runtime/` at the repository root) and its own profile (`cep-runtime`). It does not read or write your real `~/.dsh`.

```bash
# 1. Install: create the isolated profile, pnpm install, write run.sh, assert assembly
make runtime-install

# 2. Run the tests (113 cases, node:test)
make runtime-test

# 3. Print the assembled tree
make runtime-dump

# 4. Interactive chat (multi-turn; /exit to quit)
make dsh-chat
```

`make runtime-install` finishes with a `--dump-config` assertion, so a broken patch fails at install time rather than at first prompt.

### Interactive chat (`make dsh-chat`)

It starts the DSH runtime as a JSON-RPC service (the same handshake as `make runtime-smoke`), then reads
stdin line by line and sends one `session/prompt` per line, printing the assistant text and tool calls from
the `session.event` stream. Every turn shares one `sessionId` — multi-turn conversation is native to the DSH
host, and scene memory plus per-turn injection work as usual.

Two prerequisites:

1. `make runtime-install` has been run (it creates the `cep-runtime` profile under `.cep-runtime/`);
2. model credentials are available. The default provider/model is `deepseek-official` / `deepseek-flash`;
   credentials come from DSH's credential service or from the environment (for example
   `export DEEPSEEK_API_KEY=...`). Override the handshake with `DSH_PROVIDER` / `DSH_MODEL`.

Commands: `/help`, `/new` (new `sessionId`), `/session`, `/exit` (`/quit`). Exit codes: `0` normal exit;
`2` no turn succeeded (usually missing or invalid credentials); `1` handshake or assembly failure.

## Environment boundary

Two targets need the DSH desktop application installed, because they start a real kernel:

| Target | What it proves | Needs |
| --- | --- | --- |
| `make runtime-check` | the assembled tree contains `cep-context` and `sdk-jsonrpc-server` | the DSH app |
| `make runtime-smoke` | the kernel actually accepts `initialize` | the DSH app, plus `DSH_NODE_EXECUTABLE` and `DSH_INSTALL_DIR` |
| `make dsh-chat` | multi-turn conversation over `session/prompt` and `session.event` | the installed profile and model credentials |

`runtime-check` only greps two names out of the dumped config. That is why `runtime-smoke` exists: it really starts the profile and really handshakes, so a patch that assembles but fails to apply is caught.

CI skips both and says so. `make runtime-test` needs neither, and that is the target CI runs.

## The plugin patch

`cordis.patch.yml` (72 lines) is the bundle patch. On top of `@deepseek-ai/dsh-base` it:

- replaces the persona and the system prompt
- disables the title-generating LLM and HMR
- inserts `sdk-app-startup`, `sdk-jsonrpc-server` and `cep-context`

The patch **replaces** the whole config of each line it points at rather than merging, so every line writes its full config. All six fields are overridable through `CEP_*` environment variables.

## Code structure

`src/` is 3,241 lines in 9 files:

| File | Lines | Responsibility |
| --- | --- | --- |
| `index.js` | 1,283 | The `cep-context` plugin: the three wiring points, config normalization, logging |
| `cep-client.js` | 501 | CEP HTTP client: profile fetch, Provider direct read, ledger batch |
| `profile.js` | 491 | Profile facade: fetch, validate, cache, three-state staleness |
| `capability.js` | 278 | Capability tokens for direct Provider access |
| `provider.js` | 275 | Provider read entry: direct reads, plus the `http` debug path through CEP |
| `ledger.js` | 178 | Local ledger: the SDK's write and batch-upload wiring, plus ULID |
| `scene-resolver.js` | 97 | Host-side wrapper over SDK scene resolution: one Map of session to last scene |
| `roots.js` | 73 | Host path and environment facts: `ROOT_HINTS`, the minimal env |
| `sdk.js` | 65 | The SDK entry point. The only place an adapter imports from |

`scripts/`:

| Script | Purpose |
| --- | --- |
| `install.mjs` | Create the isolated profile, install, write `run.sh`, assert assembly |
| `run-tests.mjs` | Run the tests with a case-count guard |
| `smoke.mjs` | Real-kernel smoke: start the profile, send `initialize`, assert `serverInfo.name`, send `shutdown` |
| `chat.mjs` | Interactive multi-turn chat: read stdin, send `session/prompt`, subscribe to `session.event` |
| `verify-decoupled.mjs` | Prove decoupling with evidence (see below) |

## Decoupling: what it actually claims

`scripts/verify-decoupled.mjs` proves two things against a real CEP service and prints the evidence:

- **A.** A complete turn makes **0** requests to CEP, apart from the one Profile fetch at mount.
- **B.** With CEP stopped, as long as a cached Profile exists locally, the runtime still mounts and works.

That is the whole point of compiling the Profile: the runtime does not need CEP to be online. It is verifiable rather than asserted, which is why the script exists.

## Pitfalls recorded in this adapter

These cost real time and are written down so they are not re-learned:

- **`tools.restrict()` only validates global tool names.** Registration happens globally, restriction happens per agent in `agent/created`. Passing an `mcp__server__tool` form there restricts nothing and the agent keeps its native tools.
- **The child process env must be a minimal set.** Passing `{ ...process.env }` hands the host's credentials to a third-party MCP server. `roots.js` supplies only `PATH`, `HOME` and what the plan declares.
- **Only path-like arguments get anchored.** Anchoring every non-absolute argument turns `--port` into `/repo/--port`.
- **`root_hint` participates in the endpoint signature.** The same relative path under two different roots is two different files; treating them as one endpoint silently routes tools to the wrong script.

## Known limits

- **One field read is recorded, not removed.** `scene-resolver.js` reads `profile.intent_rules`. The resolution logic lives in the SDK, but *when to resolve* is host-scoped, and the existing multi-turn assertions require rules to come from the Profile. Listed in [`../../sdk/spec/DECISIONS.md`](../../sdk/spec/DECISIONS.md).
- **No real-model conversation is proven.** What is proven is the chain: mount, register, call, evidence with `source_uri`, ledger.
- **`make runtime-verify` needs the DSH desktop app**, so it cannot run in CI. The three steps are ordered rather than parallel because that order is the debugging order.
