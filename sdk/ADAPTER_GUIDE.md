# CEP SDK Adapter Guide — wiring a new host in seven steps

**English** | [中文](ADAPTER_GUIDE.zh-CN.md)

This is the operational companion to [README.md](README.md). It assumes you have read §2 of that document (the intermediate representation) and want to actually connect a host. Every step below ends with something you can run and inspect; nothing here asks you to trust a description.

Where code appears, both implementations are given: `sdk/cep-sdk-ts` (Node) and `sdk/cep-sdk-py` (Python). They have the same surface — `camelCase` vs `snake_case` — so pick the one your host speaks and ignore the other.

What you will end up with: an adapter of 450~600 non-comment lines that fetches a Profile, compiles it, translates it into your host's native configuration, injects the prompt, gates and rewrites tool calls, writes a ledger record, and can prove it stopped talking to CEP after mount.

## 0. Before you start: what does your host actually offer?

Six capabilities decide how much code you write, and two of them decide whether some of it is even possible. Check them against your host before writing anything.

| Capability | Why it decides your design | If it is missing |
| --- | --- | --- |
| MCP client support | The plan's `mcpServers` is the main payload; a host without MCP needs either an in-process bridge or the CLI channel | no MCP tools at all until you add one — the SDK's channel executors (§5.4 of the README) speak the protocol, but the host still needs a way to register the result as callable tools |
| A system-prompt injection point | Most of a Profile is text for the model: stable sections plus the tool contract | cannot connect meaningfully — the model will not know the metric definitions |
| Sectioned prompt registration | Decides whether you consume `stableSections[]` or `systemPrompt` | use `systemPrompt`; nothing is lost, only prefix-cache reuse |
| A tool allowlist / permission hook | The plan's `allowedTools` is default-deny; without a hook the host's own Bash/Write stay reachable | the adapter must not register those tools at all — then say so loudly in a warning |
| A tool-call interceptor | Default arguments and declarative-key filtering have to happen somewhere per call | you can only do it by wrapping each tool at registration time |
| A file to append audit records to | The ledger must be written locally first, uploaded later | an in-memory queue is acceptable for a prototype; it is not acceptable in production |

The three hosts that exist today take three different shapes. Find yours in this table — it determines which of the seven steps is the expensive one.

| Host shape | Example | What it costs you | Where the work concentrates |
| --- | --- | --- | --- |
| Plugin with a context object | DSH (`ctx.tools.register`, `ctx.systemPrompt.section`, `agent.ctx.tools.restrict`) | lowest: prompt sections, tool registration and the whitelist all have native slots | ledger and channel execution |
| SDK with an options object | Claude Agent SDK (`options.mcpServers`, `options.allowedTools`, `options.canUseTool`) | medium: one `canUseTool` callback carries the gate, the filtering and the defaults | permission model, because four layers must agree |
| Toolkit assembled by hand | AgentScope (`MCPClient`, `Toolkit`, `ToolMiddlewareBase`) | highest: there is no "tools only" runtime, so you build an agent; schema validation runs before middleware | MCP config translation and argument middleware |

## 1. Step 1 — Fetch the Profile

```js
// @cep/cep-sdk-ts
import { fetchProfile } from '../sdk/cep-sdk-ts/index.js'

const profile = await fetchProfile({
  cepBaseUrl: 'http://127.0.0.1:8010',
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  scopes: ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
  cacheDir: '/var/lib/cep/profile-cache'
})
console.log(profile.source, profile.etag, profile.stale)   // network | revalidated | offline_cache
```

```python
# cep-sdk-py — synchronous, unlike the Node version which returns a Promise
import cep_sdk_py as sdk

profile = sdk.fetch_profile({
    'cepBaseUrl': 'http://127.0.0.1:8010',
    'scene': 'timeliness-analysis',
    'principal': 'sub:u-chenxf@sf',
    'scopes': ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
    'cacheDir': '/var/lib/cep/profile-cache',
})
print(profile.source, profile.etag, profile.stale)   # network | revalidated | offline_cache
```

The two implementations differ in exactly one respect here: Node's `fetchProfile` is `async`, Python's is synchronous (it drives its own HTTP client). The metadata attribute names are identical (`source`, `etag`, `stale`, `fetchedAt` / `fetched_at`), so adapter code that reads them does not fork.

| Option | Required | What it is | What happens if you get it wrong |
| --- | --- | --- | --- |
| `cepBaseUrl` | yes | CEP origin, no path | trailing slashes are stripped; a path here produces a 404 that looks like a missing scene |
| `scene` | yes | Scene name | an empty name throws `TypeError` — there is no default scene |
| `principal` | effectively yes | Subject reference, sent as `X-CEP-Principal` | without it CEP answers 401 and grants no capability domain |
| `scopes` | effectively yes | Capability domains, sent as `X-CEP-Scopes` | without any, CEP answers 403 `no_scope_granted` — a subject with zero scopes is not even allowed to know which sources the scene uses |
| `cacheDir` | no | Where the Profile and its metadata are cached | without it there is no offline fallback and every start needs the network |
| `etag` | no | Last known ETag | omit it and the client uses the cached ETag; supply it only if you persist ETags somewhere else |
| `fetchImpl` / `now` / `logger` | no | Injection points for tests and for hosts with their own HTTP stack | — |

Three failure classes, and only two of them may be degraded:

| Situation | Error | What you must do |
| --- | --- | --- |
| CEP unreachable, cache present | none — returns the cached Profile with `source: 'offline_cache'` and `stale` | continue; log the cache time so nobody believes it is current |
| CEP unreachable, no cache | `ProfileUnavailableError` | the only case where failing open is defensible |
| CEP rejects (403 / 404 / 422) | the original error | propagate — using the old cache here is passing stale configuration off as current |
| Unknown `schema_version` | `ProfileSchemaError` | refuse to start; do not guess what the fields mean |
| 304 but no local cache | `ProfileUnavailableError` | clear the cache directory and retry; the conditional request had nothing to revalidate |

The metadata (`source`, `etag`, `fetchedAt`, `stale`, `cachePath`) is attached to the returned object as **non-enumerable** properties. Verified: `JSON.stringify(profile)` does not contain `revalidated`. That matters because hosts serialize the Profile all the time — into the prompt, into logs, into the ledger — and the metadata must not travel with it.

## 2. Step 2 — Compile the mount plan

```js
const plan = buildMountPlan(profile, {
  pathRoots: { cep: process.cwd(), cep_code: process.cwd() },  // your layout, not ours
  nodeExecutable: process.execPath,                            // because the host knows its Node
  providerEnv: { CEP_BASE_URL: 'http://127.0.0.1:8010' },
  hostSupportsCli: false,                                      // true only if you can execute commands
  includeSectionSource: false                                  // true would pollute the prompt prefix
})
```

```python
plan = sdk.build_mount_plan(profile, {
    'pathRoots': paths.ROOT_HINTS,
    'nodeExecutable': sys.executable,
    'providerEnv': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
    'hostSupportsCli': False,
    'includeSectionSource': False,
})
```

| Option | Default | Meaning | Why it is a parameter and not a global |
| --- | --- | --- | --- |
| `pathRoots` | not provided → **no anchoring** | Maps `root_hint` command words to absolute directories | Only the host knows its own directory layout; the same command word points at different directories on different hosts |
| `nodeExecutable` | not provided → keep as written | Replacement for a bare `node` / `nodejs` | Only the host knows which Node its subprocess must use; the SDK must not read `process.execPath` |
| `providerEnv` | `{}` | Extra env for the Provider subprocess; overrides same-named entries of `channel_config.env`, empty strings dropped | Provider endpoints differ per deployment, and D3 keeps this from becoming a copy of the host environment |
| `hostSupportsCli` | `true` | When `false`, every `cli` tool produces a "not visible on this host" warning | It is a fact about *your* host, not about CEP |
| `includeSectionSource` | `false` | Appends `（来源 <source>）` to stable-section headings | It is on by default=false because source annotations change the prompt prefix and destroy host-side prefix-cache reuse; turn it on for debugging only |
| `deniedTools` | a fixed list of host built-ins | Overrides the denied list when your host's built-in tool names differ | Built-in names are host vocabulary; the default list is `Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, … |

### 2.1 Why the purity constraint is not pedantry

`buildMountPlan` reads no disk, no clock, no environment variable. This is what makes the contract executable by two languages: every case is "given this input, produce this output", and an environment dependency anywhere inside the function makes two implementations unable to agree — at which point the 120 cases stop being a contract and become decoration.

The practical consequence for you: **if you find yourself wanting an option that does not exist, that is a design discussion, not a local patch.** Read the environment fact in your adapter and pass it in. Never reach into the SDK to read the environment.

### 2.2 The `pathRoots` trap

An empty object is not the same as "not provided". Verified on the real Profile (the message is Chinese by convention — SDK error text is part of the contract and is quoted verbatim in the cases):

```
$ node -e "buildMountPlan(profile, { pathRoots: {} })"
MountConfigError: 工具 openviking 的 channel_config.root_hint 取值 "cep" 在 options.pathRoots
里没有对应的根目录：可用的口令是 （空）。root_hint 决定相对路径锚定在哪个根，猜一个根
会读到另一个碰巧存在的同名文件。
code = mount_config_error | allowContinue = false
```

So there are exactly two valid states: omit `pathRoots` (nothing is anchored, relative paths are emitted as written) or map **every** command word the Profile uses. Mapping some of them is an error by design — a half-mapped root set means some servers silently read a file that happens to exist.

### 2.3 Inspect the plan before you translate it

Real output for the `timeliness-analysis` scene with `pathRoots` mapped to the repository root:

```
allowedTools = ["mcp__metric_platform__query_metric","mcp__metric_platform__query_ontology","mcp__metric_platform__search_kb"]
servers = ["metric_platform"]
skills = ["cep-timeliness-analysis"]
warnings = 0 []
stableSections = 1 | systemPrompt chars = 474
metric_platform = {"transport":"stdio","command":"node","args":["<repo>/mcp-server/src/server.js"],"env":{}}
skills[0] = {"name":"cep-timeliness-analysis","path":"<repo>/skills/cep-timeliness-analysis/SKILL.md","providerKey":"openviking"}
bodies = [["cep-timeliness-analysis",false,7227]]
```

The same Profile without `pathRoots` differs in exactly two places, and both are worth knowing:

```
server = {"transport":"stdio","command":"node","args":["mcp-server/src/server.js"],"env":{}}
skill  = {"name":"cep-timeliness-analysis","path":"skills/cep-timeliness-analysis/SKILL.md","providerKey":"openviking"}
bodies = [["cep-timeliness-analysis",false,7227]]
```

Four things worth noticing, because they are the four things adapters get wrong:

- `command` stays the bare word `node` in both runs. Replacing it is `nodeExecutable`'s job, and only your host can supply the value.
- `args` becomes absolute only when `pathRoots` maps the root: D4 anchors arguments that *look like paths*. Without it the relative path is emitted as written and your host resolves it against its own working directory — which works by accident when cwd happens to be the code root, and fails with "file not found" everywhere else.
- The Skill path behaves the same way, but the failure is quieter: with a relative path, `loadSkillBodies` reads it relative to cwd and reports `7227` characters above only because cwd was the repository root. From any other directory it reports `missing = true`, and the only visible symptom is a prompt with one section fewer.
- `warnings` is 0 here. On a host without CLI support, a Profile with a `cli` tool produces one warning per tool instead of dropping it silently; always log `plan.warnings` at startup.

## 3. Step 3 — Translate the plan into host configuration

The plan carries the decisions; your host needs a shape. The mapping is mechanical:

| MountPlan field | Host concept | Rule |
| --- | --- | --- |
| `mcpServers` | The host's MCP configuration | One entry per endpoint. Do **not** re-aggregate; the plan already merged by endpoint signature |
| `allowedTools` | The host's allowlist | Take it verbatim. It is already `mcp__server__tool`, deduplicated, sorted |
| `deniedTools` | The host's deny list / disabled tools | Take it verbatim, or override with `deniedTools` if your built-in names differ |
| `systemPrompt` / `stableSections` | The prompt injection point | §4 |
| `toolArguments` | Call-time default arguments | Feeding it at registration time is wrong — it must be merged per call, §5 |
| `skills` | Prompt sections, not tools | §4.2 |
| `cliTools` | The host's command executor | If `hostSupportsCli` was false, these arrived as warnings on purpose |
| `warnings` | Your log | Log all of them, at `warn`, at startup |

### 3.1 DSH: plugin with a context object

```js
// runtime/src/index.js — the plan is translated at registration, not re-planned
function registerStableSections(ctx, plan, logger) {
  for (const section of plan.stableSections) {
    ctx.systemPrompt.section({ name: section.section, order: SECTION_ORDER, text: section.content })
  }
}
// whitelist: registered tool names, applied per agent
ctx.on('agent/created', async ({ agent }) => {
  agent.ctx.tools.restrict({ allow: registered.map((item) => item.name) })
})
```

DSH registers tools globally once and applies the allowlist per agent; a failure to apply it does not fail agent creation, but it is logged as an auditability gap rather than swallowed.

### 3.2 Claude Agent SDK: options object

```js
// runtime/claude/src/mcp-mount.js
function toHostServer(entry) {
  if (entry.transport === 'http') return { type: 'http', url: entry.url, headers: pickStrings(entry.headers) }
  return { type: 'stdio', command: entry.command, args: entry.args.slice(), env: pickStrings(entry.env) }
}
const servers = {}
for (const name of Object.keys(plan.mcpServers)) servers[name] = toHostServer(plan.mcpServers[name])
```

The only real translation is `transport` → `type`; the field names differ, the semantics do not. Everything else (aggregation, naming, env minimal set) was decided upstream.

### 3.3 AgentScope: toolkit assembled by hand

```python
# runtime/agentscope/runtime_agentscope/mcp_mount.py
return StdioMCPConfig(
    type='stdio_mcp',
    command=entry['command'],
    args=[item for item in entry['args'] if isinstance(item, str)],
    env=provider_environment(entry, settings) or None,
    cwd=settings.get('cwd'),
)
```

AgentScope validates service names against `[A-Za-z0-9_-]+` at construction time. The plan's `sanitizeServerName` uses the same character class, so a plan that compiles is a plan that constructs — but assert it anyway: the error message from the host names a character class, not the Profile entry that caused it.

### 3.4 Two rules that hold on every host

1. **Never re-aggregate `mcpServers`.** One Provider per endpoint per tool is exactly the bug the plan removes (D5). If your host wants one server per tool, expand the plan's entries — do not re-derive them.
2. **Never recompute `allowedTools`.** Names arrive deduplicated, sorted, and in `mcp__server__tool` form. Recomputing them from the Profile means you are reading Profile fields the plan was supposed to hide, and then a Profile shape change breaks your adapter while the other three keep working.

## 4. Step 4 — Inject the system prompt

### 4.1 Two shapes, both real

| Host capability | Consume | Why |
| --- | --- | --- |
| Registers prompt sections individually | `stableSections[]` (`{section, content, source}`) | Prefix-cache reuse, and one section can be replaced without rebuilding the rest |
| Accepts one string | `systemPrompt` | Nothing is lost; the string is generated from the same sections |

Both are generated from the same data, so they cannot drift — that is D7's whole content. Do not "normalise" between them in the adapter: if you have sections, use sections; if you do not, use the string.

```js
// sectioned host
for (const s of plan.stableSections) {
  ctx.systemPrompt.section({ name: s.section, order: SECTION_ORDER, text: s.content })
}
// whole-string host
options.systemPrompt = plan.systemPrompt
```

### 4.2 Skill bodies are prompt, not tools

`buildMountPlan` cannot read files, so `plan.skills[]` only carries `{name, path, providerKey}`. Reading the body is a separate call (D1):

```js
const loaded = loadSkillBodies(plan)      // { bodies: [{name, path, providerKey, content, missing}], warnings }
for (const item of loaded.bodies) {
  if (item.missing || item.content === '') continue
  ctx.systemPrompt.section({ name: 'context:skill:' + item.providerKey, order: SKILL_SECTION_ORDER, text: item.content })
}
for (const warning of loaded.warnings) logger.warn(warning)
```

Verified on the real Profile: `body = cep-timeliness-analysis | missing = false | chars = 7227`. Frontmatter is stripped by the SDK — the YAML is metadata for the host, not methodology for the model.

Three rules:

- A missing Skill file must not fail the mount; it must produce a warning. Silently skipping it looks identical to "the model ignored the skill", and the human will debug the model instead of the path.
- Never inject an empty section. An empty section reads to the model as "this skill exists and says nothing".
- Never turn a Skill into a callable tool. The body tells the model *what to think about*; a tool requires the model to already know it should call it. That is circular, and in practice it is never called.

### 4.3 The empty-tools case still gets a section

If the Profile declares no tools, the tool section is not empty — it says the scene has no data access and that the model must not substitute general knowledge. An empty string would let the model assume the instructions were lost, and produce a confident, unauditable answer. This is covered by `prompt-assembly/no-tools-still-explicit`.

## 5. Step 5 — At tool-call time, three things (do not write these yourself)

### 5.1 The gate: `isToolAllowed`

```js
import { isToolAllowed } from '../sdk/cep-sdk-ts/index.js'

const verdict = isToolAllowed(plan, toolName)   // toolName may be mcp__server__tool or tool
if (!verdict.allowed) return { behavior: 'deny', message: verdict.reason }
```

Verified behaviour on the real plan:

```
ALLOW mcp__metric_platform__query_metric  bare=query_metric
ALLOW query_metric                        bare=query_metric
DENY  mcp__other_server__query_metric     bare=query_metric
      reason: 工具 mcp__other_server__query_metric 不在本场景…
DENY  mcp__metric_platform__drop_table    bare=drop_table
      reason: 工具 mcp__metric_platform__drop_table 不在本场…
DENY  Bash                                bare=Bash
      reason: 工具 Bash 在 deniedTools 显式拒绝清单里：显式拒绝优先于白名单…
```

Note the third line: a full name that names a *different* server is denied even though its bare name matches an allowlisted entry. That is deliberate — accepting it would route a request to the wrong Provider. Bare names are matched by bare name because a bare name carries no server information.

Judge against `plan.allowedTools`, never against the host's own tool list (`list_tools()` returns everything the server offers, not what this scene is allowed to use). Default must be deny; `deniedTools` must win over `allowedTools`.

### 5.2 The arguments: `toolArgumentView` + `mergeToolArguments` + a filter

```js
const view = toolArgumentView(plan, toolName)          // {name, argument_defaults}, accepts both name forms
const merged = mergeToolArguments(view, callArgs, { task: currentTask, warnings: [] })
const { args, dropped } = filterArguments(inputSchema, merged)   // needs the schema
// if the host cannot give you inputSchema in this callback:
const fallback = stripDeclarativeKeys(merged)                    // removes only known declarative keys
```

Verified:

```
view    = {"name":"query_metric","argument_defaults":{"domain":"timeliness","max_results":20}}
merged  = {"domain":"timeliness","max_results":5}
```

The three layers and their precedence: `channel_config.default_arguments` < `tool.argument_defaults` < this call's arguments. This call wins because the default is the scene's constant, not an override; `argument_defaults` beats the channel default because the Spec is a business ruling and `channel_config` is technical configuration.

`{task}` is expanded only in default values, and only when task text is available. With no task text the literal is kept **and** a warning is appended — never replaced with an empty string, because an empty search term turns a targeted query into a full scan, which is harder to notice than a failure.

Filtering is not optional. `constraints` mixes three kinds of key, and only the first may be sent:

| Kind | Examples | Treatment |
| --- | --- | --- |
| Tool arguments | `measure`, `domain`, `query`, `max_results` | keep, if `inputSchema.properties` declares them |
| Scene-level metric list | `measures[]` | drop; it is a reference list, not an argument |
| Declarative constraints | `require_source_uri`, `valid_from` | drop; never send to the server |

MCP `inputSchema` is `additionalProperties: false`, so a declarative key sent as an argument fails the call — and the server only says "invalid parameters". Use `filterArguments` when you have the schema and `stripDeclarativeKeys` when you do not; they are not interchangeable (the fallback keeps unknown keys on purpose, because without a schema guessing which key is declarative is worse than a server-side rejection).

### 5.3 The result text: `extractToolResultText`

```js
import { extractToolResultText } from '../sdk/cep-sdk-ts/index.js'
const text = extractToolResultText(hostResult)   // string | block array | {content} | {output} | {text}
```

Verified, with the exact shape a host returns:

```
read as string      -> length = 0
extractToolResultText -> "Timeliness dropped 3.2 min, mostly from hub dwell time.\nsource: metric_platform/query_metric"
nothing to extract  -> "" ""
```

That first line is the bug: read a block array as a string and you get length 0 while the data is sitting in `content[0].text`. It has been written three times in this repository, once per host.

Rules:

- Only blocks with `type === 'text'` are evidence. `image`, `tool_use`, `thinking` are not.
- Multiple text blocks are joined with `\n`, in order.
- No content returns `''`, not an exception. The caller must be able to distinguish "the tool returned nothing" (a fact) from "the call failed" (a fault).
- Never `JSON.stringify` the whole result. What you would put in the evidence field is the escaped block structure, not the evidence.

## 6. Step 6 — The ledger

```js
const record = buildLedgerRecord({
  profile,
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  resolvedBy: 'agent_default',
  tools: [{ name: 'query_metric', constraints: {...}, authz: {...} }],
  mount: { servers: Object.keys(plan.mcpServers), mergedProviders: [], channels: ['mcp', 'skill'] },
  turns: { messages: 2, toolCalls: 1, toolResults: 1 },
  runtimeLabel: 'my-host',
  outcome: 'success',
  latency: { resolve: 3, route: 1, build: 0.4 },
  nowMs: Date.now()                       // mandatory: the SDK never reads the clock
})
const path = writeLedgerLine(record, { root: '/var/lib/cep/ledger' })   // root/<day>/<manifest_id>.jsonl
```

| Input | Required | Note |
| --- | --- | --- |
| `profile` | yes | Reference for `spec_version` and `budget` |
| `scene` / `principal` / `resolvedBy` | no | Default to `profile_name` / `unknown` / `agent_default` |
| `tools`, `mount`, `turns`, `runtimeLabel`, `decisions` | no | Written into `tools_supplied` and `decisions` — the fields that make a record auditable |
| `outcome` | yes | One of `success` / `degraded` / `blocked`; anything else throws `TypeError` |
| `error` | when not success | Must be an object; a non-success record without it throws |
| `latency` | no | Rounded to 3 decimals; `total` is the sum of the rounded parts, then rounded, so it never contradicts them |
| `nowMs` | yes | Microsecond `ts` is derived from it |

Verified output shape (18 keys, in write order):

```
manifest_id,bundle_id,spec_version,profile,principal_ref,resolved_by,preloaded,tools_supplied,
decisions,conflicts,dropped,budget_declared,runtime_usage,latency_ms,outcome,error,hash,ts
ts = 2025-12-14T16:13:20.123000+08:00 | hash = sha256:d0e0a079838a78e…
```

Four properties you must not "improve" locally:

- `ts` is fixed at `+08:00` and has **microsecond** precision (D6). When the milliseconds are zero the fractional part is omitted entirely (`...T18:42:00+08:00`), because `.000000` would give one instant two string forms and make ledger ordering unstable.
- `hash` is `sha256:` over the canonical JSON of the record **minus `hash` and `ts`**. Including `ts` would make identical content hash differently on every run.
- Field names match the online Manifest exactly. Renaming one means the server needs a second parser, and that parser will drift.
- Write locally first, upload later. Ledger-before-network is what keeps offline operation auditable.

### 6.1 Batch upload and idempotency

```js
const result = await postLedgerBatch(upload, principal, records)   // {appended, skipped}
```

- 1 to 100 records per batch (`MAX_BATCH_RECORDS`); an empty batch throws rather than making a pointless round trip.
- The endpoint deduplicates by `manifest_id` and returns `appended` / `skipped` — so retrying a batch after a timeout is safe, and "skipped" is not an error.
- `createLedger({root, upload, principal})` wraps queueing, flushing on an interval (15 s default), and up to 3 retries with a 2 s delay: `record`, `flush`, `pendingCount`, `close`.
- Retry a batch; do not retry an individual record by hand. Partial batches are what the endpoint's idempotency exists for.

## 7. Step 7 — The self-check

```js
const report = checkDecoupled({ mountState, profileClient })   // or { mount: {...}, requestLog: [...] }
```

```
decoupled = false | checks = mounted=false spec_hash_present=false no_context_refetch_after_mount=false constraints_localized=false
```

You pass the two facts only your host knows: whether a mount happened (and when), and the profile client's request log. Each entry in the log is one context request. Equivalent shapes are accepted (`{mount:{profile, mountedAt}, requestLog}` or `{mounted, profile, mountCompletedAt, requests}`) — the check reads their common meaning, not your data structure.

| Check | Passes when | Detail text |
| --- | --- | --- |
| `mounted` | a mount completed | `尚未挂载` or `挂载于 <ISO>` |
| `spec_hash_present` | `Profile.spec_hash` is a non-empty string | the hash |
| `no_context_refetch_after_mount` | zero context requests occurred after the mount time | `挂载后新增上下文请求 N 次（允许 0 次）` |
| `constraints_localized` | every tool has non-empty `constraints` | `全部工具的约束已随 Profile 下发`, or the list of tools with empty constraints |

"What decoupled means" is not a slogan: it is the third check. Context is fetched once at mount; after that the runtime derives everything from the Profile it already holds. The other three checks exist because a zero request count is meaningless if nothing was mounted, or if the hash is missing, or if tools arrived without their constraints — those three are the ways a "decoupled" runtime is actually still blind.

The report goes into CI as a red assertion, and into the runbook as the thing an operator quotes. Do not soften it when it is false.

## 8. Acceptance checklist

Run these in order; each one is cheap to fix at this stage and expensive later.

| # | Check | How to see it |
| --- | --- | --- |
| 1 | The Profile is fetched, and the cache works | start twice: `source` goes `network` → `revalidated` |
| 2 | Offline fallback works | stop CEP, start again: `source = offline_cache`, `stale` set, and a warning logged |
| 3 | A 403 is not degraded | revoke a scope: the adapter must fail, not fall back to cache |
| 4 | `plan.warnings` are all logged | a Profile with a `cli` tool on a non-CLI host emits one warning per tool |
| 5 | `allowedTools` is taken verbatim | compare with `plan.allowedTools`; no extra names, no missing names |
| 6 | A host built-in is denied | call `Bash` (or your equivalent) through the gate: denied, with the `deniedTools` reason |
| 7 | A full name for another server is denied | `isToolAllowed(plan, 'mcp__other__<allowed-tool>')` → `false` |
| 8 | Default arguments actually arrive | call a tool without its required argument and confirm the default was merged, not that the server rejected it |
| 9 | A declarative key never reaches the server | assert `dropped` contains `valid_from` / `require_source_uri` / `measures` where applicable |
| 10 | Result text is non-empty when data came back | log the length of `extractToolResultText(result)`; a 0 with a successful call is the block-array bug |
| 11 | `{task}` substitution happened | grep the outgoing arguments for the literal `{task}` — it must not be there when task text exists |
| 12 | The ledger line is written before upload | kill the network, run a turn: a `.jsonl` line must still appear under `root/<day>/` |
| 13 | A replayed batch is skipped, not duplicated | `postLedgerBatch` twice with the same records: second returns `skipped > 0` |
| 14 | `checkDecoupled` returns `decoupled: true` | after one full mount and one turn, all four checks pass |
| 15 | The other implementations still pass | `make sdk-verify` and `make sdk-py-verify` — you did not change the SDK, but prove it |

If any of 5–13 fails, the cause is almost always that the adapter re-derived something the plan already decided. Look for a second implementation of aggregation, naming, defaults or text extraction before looking for a contract bug.

## 9. Pitfalls

Each of these is a real defect that occurred in this repository, not a hypothetical.

### 9.1 `content` is a block array — reading it as a string yields length 0

The host returns `[{type:'text', text:'…'}]`. Code that treats it as a string gets `0`, and the code path looks correct because it never throws. It happened on DSH, on the Claude SDK and on AgentScope, once each. Use `extractToolResultText`.

### 9.2 Full names and bare names are not symmetric

`list_tools()` returns `mcp__server__tool`; `get_tool()` wants `tool`. Every host has some version of this asymmetry. The consequence of mixing them is "the tool is in the list but cannot be called", which reads like a connection problem. Normalise in exactly one place: `isToolAllowed` for the gate, `toolArgumentView` for the arguments.

Corollary: the bare name is the part after the **last** `__`, not the third segment. Collided server names carry a fingerprint suffix (`a_b__cafa3589`), producing four-segment names like `mcp__a_b__cafa3589__tool_b`. Splitting on a fixed position drops exactly the tools that endpoint disambiguation created.

### 9.3 Default arguments that silently do not apply

A scene fixes `domain` for an ontology tool because the server's schema marks it required. If the adapter forgets to merge, the model does not send it, and the server answers "invalid parameters". Nothing indicates that a default exists and was lost. The Claude adapter shipped without this merge for a while; the same Profile worked on DSH and failed there — a behaviour fork between two hosts, not a style difference.

### 9.4 The same relative path under two roots must not merge

If the endpoint signature excludes `root_hint`, then `mcp-server/src/server.js` under two different roots looks like one endpoint and the plan merges them. One of the two scripts is then never started, and calls quietly go to the wrong Provider — with no error (D5). The plan includes `root_hint` in the signature and appends an endpoint fingerprint when a sanitized name collides. Do not "simplify" the server name back to the pre-sanitized form.

### 9.5 `env` must not inherit the host's `process.env`

`{...process.env, ...cfg.env}` hands the host's API keys, cloud credentials and internal tokens to a third-party MCP subprocess. It is a credential leak, not a convenience (D3). The plan emits a minimal set; your adapter may add `PATH` and `HOME` because it knows the host's environment, and that is the whole list. Verified in the DSH case: it used to pass everything, and the change is recorded as a leak fix rather than a behaviour regression.

### 9.6 Declarative constraints sent as tool arguments

`valid_from`, `require_source_uri`, `measures` are instructions to the model, not parameters of the tool. With `additionalProperties: false`, sending them makes every call fail. Filter with `filterArguments` when you have a schema; fall back to `stripDeclarativeKeys` when you do not, and never hand-roll the key list.

### 9.7 Passing `pathRoots: {}` is not "no anchoring"

Covered in §2.2, repeated here because it is the first error a new adapter hits: an empty mapping is a mapping that cannot resolve any `root_hint`, and the SDK raises `MountConfigError` instead of guessing a root. Omit the key entirely, or map every command word.

## Appendix A — Environment facts your adapter must supply

| Fact | Where it comes from | Typical value | If you guess it |
| --- | --- | --- | --- |
| `pathRoots` | Derive from your own file location, never hard-code | `{cep: <repo>, cep_code: <repo>, runtime: <repo>/runtime}` | hard-coded absolutes break the moment the tree moves, and the error names a missing file, not a bad root |
| `nodeExecutable` | `process.execPath` / `sys.executable` | `/usr/local/bin/node` | a bare `node` may resolve to a different runtime than the host uses, and the subprocess fails at handshake |
| `providerEnv` | Deployment configuration | `{CEP_BASE_URL: 'http://127.0.0.1:8010'}` | an empty Provider env produces a subprocess that starts and cannot reach CEP |
| `hostSupportsCli` | Whether you can execute commands | `false` on most SDK hosts | claiming `true` when you cannot silently loses a declared capability |
| `includeSectionSource` | Debug only | `false` | `true` in production breaks prefix-cache reuse and changes the prompt on every Profile revision |
| `deniedTools` | Your host's built-in tool names | rely on the default unless they differ | a host-specific name left out of the deny list stays reachable |

Two facts are per-deployment and must be configuration, not constants: `cepBaseUrl` and `cacheDir`. The repository's own rule applies — the SDK never guesses a location, because writing to the wrong place looks exactly like working.

## Appendix B — The three existing adapters, as reference implementations

| Host | Entry point | Study it for | Lines (non-comment) |
| --- | --- | --- | --- |
| DSH | `runtime/src/index.js` | sectioned prompt registration, `tools.restrict` allowlist, message-level ledger | 2218 |
| Claude Agent SDK | `runtime/claude/src/mcp-mount.js` | the four-layer permission model, `canUseTool` as gate + filter + defaults | 989 |
| AgentScope | `runtime/agentscope/runtime_agentscope/` | hand-built toolkit, `ToolMiddlewareBase.on_tool_call`, `enable_tools` not being a security boundary | 557 |

The line counts are the post-refactor figures recorded in the project plan; the DSH and AgentScope numbers reproduce exactly with non-blank, non-comment counting, while `runtime/claude/` is under active edit and will move.

Read the AgentScope one first if you are wiring a fresh host: it is the smallest, it had the least native support, and every workaround it contains is annotated with why the host required it.
