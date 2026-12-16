# CEP Claude Runtime (runtime/claude)

**English** | [中文](README.zh-CN.md)

A CEP Agent runtime built on the **Claude Agent SDK**. It fetches a scene Profile from CEP once, then executes on its own: the stable section becomes the system prompt directly, `channel_config` is translated directly into the host's native ingest mechanism (MCP server / Skill path / CLI command), and the SDK's own MCP client connects straight to the Provider — **it supplies the connection mechanism, it does not fetch data on the agent's behalf**.

- Package name: `@cep/cep-runtime-claude`
- Installed version measured locally: `@anthropic-ai/claude-agent-sdk@0.3.337` (the version actually inside `node_modules`, not the declared value)
- Node: >= 20 (v24.22.3 measured on this machine)
- Dependency shape: **has pnpm dependencies** (unlike the zero-dependency `runtime/dsh/` in the same repo)

---

## 1. How this runtime differs from `runtime/dsh/` (DSH)

The two runtimes exist side by side; neither replaces the other.

| Dimension | `runtime/dsh/` (DSH host) | `runtime/claude/` (this package) |
| --- | --- | --- |
| Host | DeepSeek Harness kernel | The CLI subprocess shipped with the Claude Agent SDK |
| Dependencies | Zero dependencies, `node` runs it directly | `pnpm install` pulls in `@anthropic-ai/claude-agent-sdk` |
| Profile contract | `GET /v1/profiles/{scene}` | **The same contract, field for field** |
| Tool ingest | The host's own MCP client | The SDK's `options.mcpServers` |
| Ledger fields | CEP Manifest | **The same set of fields** (can be batched back directly) |
| Code relationship | — | **Deliberately does not import `runtime/dsh/`** |

**The same tool ingest mechanism** refers to the same **design**: both treat `channel_config` as the statement of how to connect, both anchor relative paths to absolute local paths via `root_hint`, both connect straight to the Provider with the host's native MCP client, and neither fetches data through the CEP proxy.

**Deliberately no import** is a hard requirement: one failing to install must not take the other down. So `profile-client`, `system-prompt`, `mcp-mount` and `manifest-ledger` each have their own implementation in this directory — behaviour aligned, code not shared.

---

## 2. Install and run

```bash
# 1. Install dependencies (or use make claude-install)
cd runtime/claude
node /path/to/pnpm.mjs install

# 2. Run the tests (54 cases, node:test; no real CEP, no CLI started)
make claude-test          # equivalent: node --test test/*.test.mjs

# 3. Interactive chat (multi-turn; needs real credentials, see section 3)
make claude-chat

# 4. Run the demo (five stages; stage 4 needs real credentials, see section 3)
make claude-demo

# 5. Full verification (install + tests + demo; the demo may exit with code 2)
make claude-verify
```

Prerequisite: the CEP service is reachable at `CEP_BASE_URL` (default `http://127.0.0.1:8010`), or a Profile cache for that scene already exists locally.

Available environment variables:

| Variable | Default | Notes |
| --- | --- | --- |
| `CEP_BASE_URL` | `http://127.0.0.1:8010` | CEP service address |
| `CEP_SCENE` | `timeliness-analysis` | Scene name |
| `CEP_PRINCIPAL` | `sub:u-cep-runtime-claude@sf` | Principal reference |
| `CEP_SCOPES` | see `scripts/demo.mjs` | Capability-domain scope list |
| `CEP_CLAUDE_HOME` | `<cep>/.cep-runtime/claude-runtime` | Isolated home (Profile cache and ledger) |

The demo script's exit codes carry meaning; do not dress them up:

- `0` the whole flow completed, including a real natural-language answer
- `2` **environment insufficient**: the process started, MCP was mounted, tools loaded, but real inference was refused (missing credentials / quota)
- `1` real error: cannot get the Profile, mounting failed, protocol anomaly

`make claude-demo` treats this boundary as an **expected outcome**: the script itself still returns `2`, but the Make target prints one line about the boundary and exits `0` — reporting a known environment boundary as `make: *** Error 2` would make people think the target is broken, and real code failures would drown in that false red.
Real failures still fail: any exit code that is neither `0` nor `2` is passed through unchanged, with an explicit message that this is not missing credentials and the error above needs fixing.

### Interactive chat (`make claude-chat`)

`make claude-demo` runs one turn and exits, for checking the wiring evidence. For multi-turn
conversation use `make claude-chat` (or `cd runtime/claude && node scripts/chat.mjs`):

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # or ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
make claude-chat
```

It mounts the Profile once, then reads stdin line by line; each line becomes one `runTurn()`
call that passes the previous turn's `session_id` back as `resume`, so the second turn can see
what the first one said. It does not re-fetch the Profile or remount MCP between turns.

Commands:

| Command | Effect |
| --- | --- |
| `/help` | Show the command list |
| `/new` | Start a new session on the next turn (do not resume history) |
| `/session` | Show the current session id |
| `/exit`, `/quit` | Quit |

Exit codes: `0` normal exit; `2` tried but no turn succeeded (usually missing credentials or quota); `1` startup error (cannot get the Profile, mounting failed). Without credentials the script still completes mounting and prints the environment boundary rather than pretending the conversation succeeded.

---

## 3. Credential requirements and their boundary (must read)

**Measured on this machine: there are no valid Anthropic credentials.** So the acceptance boundary for this runtime is:

> The process starts, `system/init` is obtainable, the MCP server can be mounted and is reported as `connected` by the SDK, the tools declared by the Profile are loaded, and the example code runs end to end.
>
> **Real conversation has not been verified, and we do not pretend it has.** Stage 4 stops here.

Two failure shapes were observed (both classified as environment insufficient, exit code 2):

1. No credentials at all → `apiKeySource=none`, the assistant message carries `error: authentication_failed`, and the body is `Not logged in · Please run /login`.
2. Credentials present but invalid / quota exhausted → the corresponding `rate_limit`, `billing_error`, `429` and similar signals, likewise classified as environment insufficient.

At stage 4 the demo prints:

```
已达成本机环境边界：装配成立，推理调用被拒。
归类=environment，错误码=authentication_failed
...
补全方法：设置环境变量 ANTHROPIC_API_KEY（真实 Anthropic 凭据），
或设置 ANTHROPIC_BASE_URL 指向可用的兼容网关
（此时通常还要一并设置 ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY）。
```

To actually run an end-to-end conversation, the user must supply one of the combinations below:

```bash
# Option 1: real Anthropic credentials
export ANTHROPIC_API_KEY=sk-ant-...

# Option 2: compatible gateway
export ANTHROPIC_BASE_URL=https://your-gateway.example.com
export ANTHROPIC_AUTH_TOKEN=...        # or ANTHROPIC_API_KEY
```

This repo contains no credentials and will not apply for any on your behalf. Once supplied, `make claude-demo` should complete all five stages (stage 4 then produces a real result instead of stopping at `system/init`).

**Why environment insufficient gets its own exit code**: missing credentials need a person to fix the configuration, and retrying ten thousand times will not help; runtime errors need a person to change code. Merged into the same `1`, CI treats not-configured-credentials as broken-code, and in the end nobody takes the red light seriously again.

**Why `ready` is separate from did-it-answer**: without credentials `ready` is still true (init obtained + MCP `connected`); otherwise this code could only ever prove it fails to run in a credential-free environment, never that the mounting is correct.

---

## 4. Security boundary: only the tools the Profile declares

A read-only runtime doing business timeliness analysis **should not have a shell**. Claude Code ships `Bash`, `Read`, `Write`, `Grep`, `WebFetch` and others; handing them over turns a read-only analysis assistant into a machine with a shell: it could change configuration, read credentials out of environment variables, and write data anywhere.

So this runtime's allowlist is **deny by default**, not allow-by-default-plus-exclusions. Four layers stack:

| Layer | SDK option | Effect |
| --- | --- | --- |
| 1 | `tools: []` | Remove all host-provided tools from the available tool set wholesale |
| 2 | `disallowedTools` | Explicitly exclude the high-risk list (`Bash`, `BashOutput`, `KillShell`, `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `Task`, `Agent`, `TodoWrite`, `AskUserQuestion`) — defence in depth, in case some version ignores layer 1 |
| 3 | `allowedTools` | Auto-allow only the MCP tools the Profile declares (shaped `mcp__<server>__<tool>`) |
| 4 | `canUseTool` | The last gate: anything not on the allowlist is denied, and the reason is written into the ledger |

Two more settings are easy to overlook but belong to the boundary just as much:

- **`settingSources: []`**: does not load the host user's `~/.claude` or the project `.claude` settings. Those settings may contain hooks, extra MCP servers, `CLAUDE.md` — any one of which would bypass the allowlist. **An allowlist is only an allowlist when no other source can add tools.**
- **Host credentials are not passed to Provider processes**: the MCP subprocess's `env` holds only `PATH`, `HOME`, the `env` declared by the Profile, and the runtime-injected `providerEnv`. `ANTHROPIC_*` is never passed through — a Provider is a read-only data source and does not need model credentials; giving it one would wire the data source into a billing account.

One known detail about layer 4: the SDK reports `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`, because tools already listed in `allowedTools` are auto-allowed before the callback. This is expected — layer 3 covers declared-tools-work, layer 4 covers anything-undeclared-is-forbidden. Making **every** call go through the callback requires switching to a `PreToolUse` hook; that is listed in section 9 under what is still missing.

---

## 5. Scene resolution: hit takes it, zero hits reuse the last one

Every turn resolves the scene from this turn's task text before executing: a rule hit is used as-is; zero hits reuse the previous scene; if a different scene is resolved and the local cache holds that scene's Profile, it switches over — and if it cannot be obtained, it warns and keeps the current scene.

The four outcomes, and what the ledger records as `resolved_by`:

| Situation | Behaviour | `resolved_by` |
| --- | --- | --- |
| The task text hits an intent rule | Use the hit scene | `intent_rules` |
| Zero hits, this session already has a last scene | Reuse the last one (and say so in the log) | `agent_default` |
| Zero hits, no memory, a configured default scene | Use the configured scene | `agent_default` |
| Zero hits, no memory, no configured scene | Throw `SceneUnresolvedError` — never run silently on an empty scene | — |

Scene switching does not remount silently. Switching a scene replaces the system prompt, the tool allowlist and the permissions; it costs a lot and can fail. When the target scene's Profile cannot be obtained (CEP only compiled the current scene, and nothing is cached locally), this runtime warns and keeps the current scene, and this turn's ledger records the **actual** scene in force — `resolved_by` is `agent_default` (reused), not `intent_rules` (hit). A silent remount would leave the user thinking the scene changed while the old constants are still in force.

Implementation: `src/scene-tracker.js` (87 lines) holds one variable for "the last scene this session resolved successfully" plus logging; normalisation, pure matching, the precedence order and the four outcomes all live in the SDK — this package only keeps the memory. Tests: `test/scene-resolution.test.mjs` (6 cases: intent-rule hit, zero-hit reuse, unresolved with no memory, two consecutive turns on one runtime, hit-but-uncached warns and keeps, hit-and-cached switches).

---

## 6. Capability supply: aggregate by ingest endpoint, not by tool

The core of requirement one is not fetching data on the agent's behalf. `channel_config` is the ingest description for the host, not a CEP data-fetch endpoint.

Tools with `channel=mcp` in `tools[]` are translated into `options.mcpServers`, aggregated in two levels:

1. **Tool → Provider**: prefer `tool.provider_id` (optional field, backward compatible); when absent, match uniquely across `providers[]` by `channel_config`; when neither resolves, derive a stable name from the endpoint fingerprint.
2. **Provider → ingest endpoint**: merge by the fingerprint of `transport`, `command`, `args`, `env`, `url`.

Level 2 cannot be skipped: during this repo's demo the three Providers `metric_platform`, `ontology` and `rag` point at **the same** `mcp-server`. Aggregating by `provider_id` alone yields three identical stdio descriptions — that is, three processes started for one service. After merging, the entry name is the lexicographically smallest provider name in the group, and the merged providers are recorded in `mergedProviderIds`.

The real aggregated output (`make claude-demo` stage 3, measured this run):

```json
{
  "metric_platform": {
    "type": "stdio",
    "command": "/path/to/node/bin/node",
    "args": [
      "/path/to/repo/mcp-server/src/server.js"
    ],
    "env": {
      "PATH": "/path/to/node/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "HOME": "/home/you",
      "CEP_BASE_URL": "http://127.0.0.1:8010",
      "CEP_PRINCIPAL": "sub:u-cep-runtime-claude@sf",
      "CEP_SCOPES": "context.read,tool.read,metric:read:sc,ontology:read:logistics,rag:read:kb"
    }
  }
}
```

Three Providers / three tools → **one** server entry, **one** subprocess.

A few translation details:

- `transport: stdio` → `{ type:'stdio', command, args, env }`; `transport: http` → `{ type:'http', url }`.
- `command: node` becomes `process.execPath`: a Profile is a cross-machine artifact, `node` means use the host's own runtime, and the host's `PATH` usually has no node in it.
- Relative paths in the arguments are anchored to absolute paths by `root_hint`. The subprocess working directory is not decided by this runtime; relying on the working directory yields symptoms like MCP-connected-but-all-tools-empty, which are extremely hard to attribute.
- Tools with `channel=skill` / `channel=cli` do **not** go into `mcpServers`; they are only resolved into absolute paths / commands and handed to the host — see section 7.
- Tools with `channel=http` are registered as a debug channel and not mounted: it maps to `POST /v1/providers/{id}/read`, and requirement one makes clear it stays a debug channel for local fixtures, no longer the main path.

---

## 7. Handling the Skill and CLI channels

| Channel | What this runtime does | Fetches data on the agent's behalf |
| --- | --- | --- |
| `mcp` | Produces `options.mcpServers`; the SDK starts a subprocess or connects to an existing address | No |
| `skill` | Resolves `name` / `path` into absolute paths and hands them to the host as the ingest description | No |
| `cli` | Resolves `command` / `args_template` / `stdin_template` into a command description | No |
| `http` | Registered as a debug channel; only attempted with an explicit `includeHttpChannel` | Yes (debug only) |

The Skill channel currently only does resolve-and-report, and does not pretend to mount. The reason, stated plainly: the `skills` option of SDK 0.3.337 only accepts **already discovered** skill names (a `.claude/skills/` layout or the `plugin:skill` form), whereas the Profile ships paths like the repo's `skills/cep-timeliness-analysis/SKILL.md` — the two are not the same layout. Forcing it into `skills` only produces a silently ineffective mount, which is worse than saying plainly not mounted.

---

## 8. Code structure

```
runtime/claude/
  package.json
  src/                          1,822 lines across 9 .js files
    runtime.js                    699  mount / runTurn / checkDecoupled / failure classification
    mcp-mount.js                  412  channel_config → mcpServers / allowlist / four-layer defence
    profile-client.js             219  fetch Profile: ETag/304, memory + disk cache, offline fallback, version rejection
    manifest-ledger.js            127  local JSONL ledger (fields identical to the CEP Manifest)
    scene-tracker.js               87  scene memory (one variable for the last resolved scene) + logging
    index.js                       87  public facade (the only outward entry)
    paths.js                       80  repo root derivation, root_hint resolution, time format
    sdk.js                         57  this runtime's only import surface onto sdk/cep-sdk-ts
    system-prompt.js               54  stable section → system prompt; metric constants → additional section
  scripts/
    demo.mjs                          five-stage demo case
    chat.mjs                          interactive multi-turn chat (reads stdin, resumes session)
  test/                          6 files, 54 cases
    profile-mount.test.mjs         19 cases: fetch, cache, offline, version, aggregation, allowlist, determinism, channel boundaries (name collision, Skill source, cli visibility)
    runtime-ledger.test.mjs        11 cases: four-layer defence, failure classification, ledger format, decoupling self-check, interruption
    message-summary.test.mjs        8 cases: the demo summary must not lie (full body output, length not miscounted, empty results reported as such, single lines not wrapped)
    scene-resolution.test.mjs       6 cases: intent-rule hit, zero-hit reuse, unresolved with no memory, two consecutive turns on one runtime, hit-but-uncached warns and keeps, hit-and-cached switches
    public-facade.test.mjs          3 cases: the public facade loads, the core exports are complete, a real mount plan can be built through the facade
  README.md
```

### Decoupling self-check (R7)

`runtime.checkDecoupled()` asserts that nothing goes back to CEP for context after mounting, using **evidence** rather than self-declaration. Four assertions:

| Assertion | Criterion |
| --- | --- |
| `mounted` | Mounting has happened, and the mount time is reported |
| `spec_hash_present` | The Profile carries `spec_hash`, so the basis of this execution can be pointed at |
| `no_context_refetch_after_mount` | In the Profile client's request trace, the number of new requests after the mount time must be 0 |
| `constraints_localized` | Every mounted tool's `constraints` is non-empty — the metric constants really are local, no need to go back to CEP |

If the first assertion were enough, it would amount to self-certification: there being no second call in the code does not prove some branch will not quietly go back to CEP.

---

## 9. What is still missing (recorded as it stands)

1. **Real conversation is unverified.** No credentials on this machine; end to end goes only as far as `system/init` and MCP `connected`. After supplying credentials, rerun `make claude-demo` and confirm stage 4 produced a real result.
2. **Gating every tool call needs a `PreToolUse` hook.** Currently `allowedTools` shadows `canUseTool` (the SDK warns about it), so layer 4 effectively only catches undeclared tools. To audit even declared calls one by one, switch to a hook and write each decision into the ledger.
3. **The Skill channel only resolves, it does not mount.** This waits on SDK support for registering a single skill by path, or on the host pre-placing it in the `skills` directory.
4. **The CLI channel only produces a description, it does not execute.** The command templates' Chinese placeholders have no evaluator yet; the host renders them for now.
5. **Batch reporting is not wired.** The ledger already lands on disk isomorphic to CEP by `manifest_id`, but the sender for `POST /v1/manifests/batch` is not written yet (the DSH Runtime side has it; this package can follow it and align the retry and idempotency semantics).
6. **Session resume is wired, but only verified at the wiring layer.** `runTurn()` now passes the previous turn's `session_id` back as `resume`, so the second turn can see what the first one said. A scene switch clears it on purpose (new scene means new definitions), `freshSession: true` forces a new session, and `report.sessionId` plus `getSessionId()` let a caller resume across processes. Seven cases in `test/session-resume.test.mjs` lock this down. **Not yet verified:** real multi-turn conversation with credentials — this machine has none, so what is proven is "resume was passed, a scene switch cleared it, an unreadable id is not wiped", not "the model actually remembered the previous sentence".
7. **The `mergedProviderIds` naming may be counter-intuitive.** After merging, the three Providers are called `metric_platform` (lexicographically smallest), and a reader unfamiliar with it cannot tell it also serves ontology and rag. A more thorough approach is to add an explicit `mcp_server_name` field to Provider and hand naming back to configuration.
