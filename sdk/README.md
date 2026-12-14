# CEP SDK — one contract, two implementations, N hosts

**English** | [中文](README.zh-CN.md)

The CEP SDK sits between a scene Profile compiled by CEP and the host runtime that has to turn that Profile into working tools, one system prompt, a permission boundary and an audit record. It exists because three hosts — DSH, the Claude Agent SDK and AgentScope — had already solved the same concerns three times and produced three different answers on most of them.

This document is an engineering manual for the engineer who is about to wire a fourth host. It is not a product page: every number below was measured in this repository, and the things the SDK does *not* buy you are in §8 with the same weight as the things it does.

## 0. Who this is for

Read this if you are about to connect a new agent host to CEP and you want to know:

- which parts of the work you can skip entirely (§5),
- which parts you still have to write, and how many lines they cost on the three hosts already done (§8),
- how to prove that what you wrote behaves like the other three hosts (§7).

You do not need to read `sdk/spec/` before your first adapter. You do need it when a case fails and you have to decide whether the contract or your adapter is wrong.

## 1. The problem: ten divergences, and only one of them ever crashed

Putting the DSH and Claude implementations side by side produced ten concrete divergences. Seven required a ruling and are recorded in `sdk/spec/DECISIONS.md` (D1–D7). Three were the same bug written three times.

| # | Concern | What actually happened | Ruling |
| --- | --- | --- | --- |
| 1 | Skill bodies in the prompt | DSH injected `SKILL.md` bodies into a stable section; Claude's prompt never contained `skill` anywhere | D1 |
| 2 | `constraints` as tool arguments | DSH filtered by `inputSchema`; Claude passed `valid_from` through, and the server rejected every call (`additionalProperties:false`) | D2 |
| 3 | stdio `env` | DSH sent `{...process.env}` to every Provider subprocess; Claude sent a minimal set | D3 |
| 4 | Argument path anchoring | DSH joined *every* non-absolute argument to the root, turning `--port` into `/repo/--port` | D4 |
| 5 | Endpoint signature | Both sides excluded `root_hint`, so the same relative path under two roots merged into one server | D5 |
| 6 | Ledger timestamp | DSH wrote microseconds, Claude wrote seconds | D6 |
| 7 | Prompt shape | DSH registers sections one by one; Claude accepts one whole string | D7 |
| 8 | Tool name normalisation | Each host paired full name `mcp__server__tool` with bare name `tool` in its own way | §3.8.1 |
| 9 | Default arguments | The Claude side applied `toolArguments` nowhere; the server only ever said "invalid parameters" | §3.8.2 |
| 10 | Result text extraction | All three hosts read a block array as if it were a string and got length 0 while the data was present | §3.8.3 |

Nine of these ten never throw. They produce a runtime that starts cleanly, answers confidently and is wrong — a credential leak (3), a silently wrong file (4, 5), a call that fails without a diagnosable cause (2, 9), an audit record you cannot sort (6), an evidence string that is empty while the answer quotes it (10).

That asymmetry is the whole argument for this repository. A shared library saves lines only in proportion to how much code is duplicated, and measurement shows that is little (§8). It saves *divergence* in proportion to how many independent implementations exist, and that is the expensive part.

The duplication itself, before the SDK, looked like this:

| Work item | DSH | Claude | AgentScope |
| --- | --- | --- | --- |
| Resolve `root_hint` → absolute path, replace bare `node` | own module | own module | own function |
| Aggregate Providers into one entry per endpoint | own logic | own logic | reuses SDK output |
| Compute the tool allowlist | own logic | own logic | own logic |
| Merge default arguments, expand `{task}` | own logic | missing | own logic |
| Filter `constraints` by `inputSchema` | own logic | missing | own logic |
| Assemble the system prompt incl. Skill bodies | own logic | partially missing | own logic |
| Build the ledger record | own logic | own logic | own logic |
| Normalise tool names, extract result text | own logic | own logic ×2 | own logic |

Eight rows, three hosts: the same decisions made in three places, with nobody to say which one was right. That is the state §2 replaces.

### 1.1 What the same adapter looked like before

A host adapter had to answer all of this itself, in its own vocabulary, with no shared definition of "mounted":

```js
// a host adapter, before the SDK — every name below was host-specific
const bindings = await resolveProviders(profile)             // 1. which server owns which tool
const servers = {}                                           // 2. one entry per endpoint
for (const tool of profile.tools) {
  const cfg = tool.channel_config || {}
  const command = cfg.command === 'node' ? process.execPath : cfg.command   // 3. bare-node swap
  const args = (cfg.args || []).map((a) => path.isAbsolute(a) ? a : path.join(root, a))
  servers[...] = { type: 'stdio', command, args, env: { ...process.env, ...cfg.env } }  // 4. env
}
const allow = profile.tools.filter(isMcp).map((t) => 'mcp__' + ...)  // 5. allowlist
const prompt = profile.stable_sections.map(render).join('\n\n')       // 6. prompt
// 7. ledger, 8. self-check, 9. default args, 10. result text: all still to write
```

Each of the ten numbered decisions was a place where two hosts could disagree, and six of them did. The SDK replaces this block with one call and moves the disagreement into `DECISIONS.md`, where it is argued once and locked by cases.

## 2. The solution: an intermediate representation, not a config generator

```
Profile (compiled by CEP)
        │  buildMountPlan(profile, opts)   ← pure function, no IO
        ▼
MountPlan (host-agnostic, 13 fields, schema in sdk/spec/mount-plan.schema.json)
        │  adapter translation             ← your code, 450~600 lines
        ▼
Host shape (ctx.tools.register / options.mcpServers / Toolkit)
```

The important word is *intermediate*. `buildMountPlan` does **not** emit Claude's `mcpServers` or DSH's tool registration calls. It emits a plan that says what must be mounted; the adapter says where.

Three reasons this order matters, and all three are falsifiable:

1. **The core would depend on every host's API.** If the planner produced host configuration directly, adding a fourth host would mean editing the core — and every host-specific field would leak into the contract cases, which then could not be run by a second language at all.
2. **The pure-function constraint is what makes two implementations provable.** `buildMountPlan` reads no disk, no clock, no `process.env`. Every environment fact — path roots, the node executable, provider env, host capabilities, denied tools — is an explicit option. If a single one of those leaked out of the parameter list (e.g. resolving bare `node` via `process.execPath`), the TypeScript and Python sides could never produce the same output, and the whole case suite would become decorative.
3. **Host capability differences become data, not branches.** DSH can register prompt sections individually; Claude takes one string. Instead of degrading DSH to the lowest common denominator, the plan carries both `stableSections[]` and `systemPrompt`, generated from the same data (D7).

`MountPlan` is 13 fields: `profileName`, `specVersion`, `specHash`, `systemPrompt`, `stableSections`, `mcpServers`, `allowedTools`, `skills`, `cliTools`, `toolArguments`, `deniedTools`, `warnings`, `debugEndpoint`. None of them names a host API. That is the test: if you can read a field and know which framework consumes it, the plan is not neutral yet.

Two of the seven core functions are allowed to touch the world: `fetchProfile` (network + disk cache) and `checkDecoupled` (reads runtime state). The other five are pure. The split is deliberate — those two are exercised by each language's own tests, not by the language-neutral cases (§7).

## 3. Two implementations, one contract

| Directory | What it is | Files | Lines (`wc -l`) |
| --- | --- | --- | --- |
| `sdk/cep-sdk-ts/` | Node implementation, plain ESM JavaScript, zero runtime dependencies, no build step | 15 src / 9 test / 1 script | 4947 src / 1372 test / 498 script |
| `sdk/cep-sdk-py/` | Python implementation, depends on `pyyaml` only | 15 pkg / 11 test / 2 script | 4965 pkg / 1668 test / 1241 script |
| `sdk/spec/` | Language-neutral contract: schema, 120 cases, 7 rulings, API doc, refactor plan, decomposition analysis | 4 md + 1 schema + 10 case files | 1534 md / 5968 json |

`sdk/ts/` is named `ts` but contains no TypeScript: the sources are `.js` files and there is no `tsconfig.json` and no compile step, which is how it stays at zero runtime and zero build dependencies. It requires Node 20 or newer (`engines` in its `package.json`).

Keeping two implementations is a cost, and it is paid deliberately: a Python host cannot import a JavaScript library, and three of the four existing hosts are Python or mixed. The alternative — one implementation plus a subprocess bridge — would put a process boundary in the middle of the hot path (every tool call), which is worse than the duplication.

But two implementations drift. Not loudly: one side changes a merge order, the other does not, and you get "the same config behaves differently in two hosts", which is the most expensive class of bug to find. So the contract is not the source code and not a prose document; it is **120 executable cases in `sdk/spec/cases/*.json`** that both sides must pass, plus a **differential test** that feeds both sides the same input and compares the SHA-256 of their canonical JSON byte for byte.

Running the same cases on both sides is *not* evidence of equivalence: both could be wrong in the same way, or a case might only cover the half of the behaviour one side implements. The differential test is the hard evidence, because it compares output that the cases never enumerated.

| Segment | Corpus | Size | Result |
| --- | --- | --- | --- |
| A | Boundary values from `API.md` §1.2.1 (number formats, UTF-16 ordering, non-ASCII) | 42 cases | byte-identical, 0 differences |
| B | Random nested JSON (seed 20261214, depth ≤ 5, 47 keys outside the BMP, 129 special numbers, 48 non-ASCII strings) | 240 groups | digest identical, 0 differences |
| C | The real Profile from `http://127.0.0.1:8010`, five option sets | 5 groups | byte-identical, 0 differences |
| D | Adapter-helper inputs (allowedlist gate 201, argument view 201, result text 66) | 468 cases | byte-identical, 0 differences |

### 3.1 Four traps that only the differential test can catch

These live in `API.md` §1.2.1. None of them is visible by reading either implementation; all four are consequences of JavaScript and Python having different defaults for the same operation. They are listed here because a new implementation in a third language will meet them again.

| Trap | JavaScript | Python default | What must be emitted |
| --- | --- | --- | --- |
| Number format | `1e-7` | `1e-07` | `1e-7` (ECMAScript `Number::toString`) |
| Integral floats | `100` | `100.0` | `100` |
| Key ordering | UTF-16 code units | Unicode code points | UTF-16 (they invert outside the BMP) |
| Non-ASCII | emitted as-is | `\uXXXX` unless `ensure_ascii=False` | emitted as-is |

There is a fifth, quieter one: integers above 2^53 must be converted to floats first, because `JSON.parse` in JS loses precision anyway. A Python implementation that preserves the exact value will produce a different digest for the same Profile.

## 4. Quick start

Three lines of pseudo-code summarise what an adapter does once the SDK is in place:

```
profile = fetchProfile({cepBaseUrl, scene, principal, scopes, cacheDir})
plan    = buildMountPlan(profile, {pathRoots, nodeExecutable, providerEnv, hostSupportsCli})
host    = translate(plan)   // mcpServers → host MCP config, allowedTools → host allowlist,
                            // systemPrompt → host prompt slot, toolArguments → call-time merge
```

Everything below `translate` is your code; everything above it is the SDK's. A real run against the CEP service on `127.0.0.1:8010`, with the `timeliness-analysis` scene:

```js
// #cep-sdk-ts — imports resolve from sdk/cep-sdk-ts/index.js
const profile = await fetchProfile({
  cepBaseUrl: 'http://127.0.0.1:8010',
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  scopes: ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
  cacheDir: '/tmp/cep-cache'
})
const plan = buildMountPlan(profile, { pathRoots: { cep: process.cwd() } })
```

```
source = revalidated | etag = "sha256:d165121e…" | stale = false
JSON.stringify(profile) carries source metadata = false
allowedTools = ["mcp__metric_platform__query_metric","mcp__metric_platform__query_ontology","mcp__metric_platform__search_kb"]
servers = ["metric_platform"]
skills = ["cep-timeliness-analysis"]
warnings = 0 []
stableSections = 1 | systemPrompt chars = 474
metric_platform = {"transport":"stdio","command":"node","args":["mcp-server/src/server.js"],"env":{}}
```

`source = revalidated` means the second run reused the ETag and got a 304, yet the caller sees a complete Profile. The `source`/`etag`/`stale` metadata is attached as non-enumerable properties, so `JSON.stringify(profile)` — which hosts do all the time — does not carry it into the Profile body.

The Python side produces the same values from the same Profile (`allowedTools` identical, `systemPrompt` also 474 characters), which is the point of §3.

## 5. The API: seven core functions and three adapter helpers

### 5.1 Seven core functions

| Function | What it does for you | Pure |
| --- | --- | --- |
| `fetchProfile` | Pulls the scene Profile with an ETag conditional request, keeps a disk cache, and falls back to it when CEP is unreachable — without letting a stale cache impersonate current configuration | no |
| `buildMountPlan` | ★ Turns a Profile into a host-agnostic plan and assembles the system prompt: endpoint aggregation, server naming, path anchoring, env minimal set, channel dispatch, prompt rendering | yes |
| `mergeToolArguments` | Merges `channel_config.default_arguments` < `argument_defaults` < this call's arguments, and expands `{task}`; warns instead of silently emitting the literal when there is no task text | yes |
| `filterArguments` | Keeps only the keys the target tool's `inputSchema` declares, records the rest as `dropped` — this is what stops declarative constraints from being sent as tool arguments (D2) | yes |
| `buildAllowlist` | Extracts `mcp__server__tool` names from the plan, deduplicates, sorts; host built-ins, skill and cli channels are dropped | yes |
| `buildLedgerRecord` | Builds a record whose field names match the online Manifest exactly, with a `ts` at microsecond precision and a `hash` that excludes `ts` and itself | yes¹ |
| `checkDecoupled` | Runs the four checks that together prove "zero context refetch after mount", and returns them in a fixed order so they can be posted as evidence | no |

¹ Pure for every input the contract cases use, because those always inject `manifestId` and `bundleId`. When both are omitted the implementation generates a ULID from an 80-bit random part, so that path is not reproducible — inject the ids explicitly if you need to compare records byte for byte.

### 5.2 Three adapter helpers

These are not part of the CEP contract. They are in the SDK because three adapters each wrote them once and each got one wrong:

| Helper | What it does for you | The bug it prevents |
| --- | --- | --- |
| `isToolAllowed(plan, name)` | Whitelist gate over `MountPlan.allowedTools`, accepting both `mcp__server__tool` and `tool`, default-deny, with `deniedTools` taking precedence | Full-name/bare-name asymmetry — AgentScope's `get_tool` wants the bare name while `list_tools` returns the full one |
| `toolArgumentView(plan, name)` | Wraps the already-merged `toolArguments` entry into the `{name, argument_defaults}` shape `mergeToolArguments` expects, for both name forms | Default arguments silently not applied; the server only answers "invalid parameters" |
| `extractToolResultText(value)` | Reads text out of a string, a block array, or a nested `{content}` / `{output}` / `{text}` object; returns `''` when there is genuinely nothing | Reading a block array as a string and getting length 0 while the data is in there |

The gate returns a `reason` string that names the party who must fix it, not just the refusal. A refusal that says "not allowed" sends the host engineer to edit the adapter, when the correct action is for CEP to declare the capability in the Profile and re-deliver it.

### 5.3 The error model you must not shortcut

Hosts already have their own error classes, so an `instanceof` check on an SDK error fails inside your adapter — and the failure is not symmetric. A 403 that should stop the run is treated as a network blip, the model keeps answering with the wrong metric definition, and nothing is logged. The contract therefore judges errors by shape, not by prototype chain (`API.md` §1.4):

| Field | Meaning | How you use it |
| --- | --- | --- |
| `code` | One of `ERROR_CODES` (e.g. `cep_api_error`, `cep_unavailable`, `mount_config_error`) | For logging and for metrics labels |
| `status` | Associated HTTP status, or `null` | 4xx means CEP gave a verdict; 5xx means CEP was unreachable |
| `allowContinue` | `false` means stop; `true` means this turn may continue | The single field that decides fail-closed vs fail-open |

Read `allowContinue` rather than inferring from the class. `shouldFailClosed(err)` and `classifyCepError(err)` implement exactly the order the contract specifies, and they behave correctly on errors raised by the other implementation.

Two error families never degrade: `MountConfigError` (the Profile does not match what this runtime understands — guessing a value produces a runtime that starts and reads the wrong data) and `ProfileSchemaError` (the schema version is unknown — do not guess field meanings). Everything about availability is different: an unreachable CEP with a valid cache is a normal degraded state, and `fetchProfile` already handles it.

### 5.4 The channel executors

A Profile does not only describe *what* is available, it describes *how to reach it*. Somebody has to actually spawn the subprocess and speak MCP, and that is not host-specific, so it is in the SDK rather than in each adapter:

| Export | Why it is here |
| --- | --- |
| `createMcpChannel` | Speaks MCP over stdio or HTTP: handshake, `tools/list`, `tools/call`, evidence-text parsing, connection reuse |
| `createCliChannel` | Expands a command template and runs it, with the same result shape as the MCP channel |
| `loadSkillBodies` | Reads `SKILL.md` files and strips frontmatter (D1's IO half; the planner itself cannot read disk) |
| `canonicalJson` / `contentDigest` | The only digest algorithm both implementations may use — re-deriving it in an adapter is how digests drift |

Adapters that use these do not re-implement transport, and a fourth host inherits MCP support on day one.

## 6. Repository map

| Path | Lines | What is in it |
| --- | --- | --- |
| `sdk/spec/API.md` | 695 | The contract: conventions, MountPlan fields, the seven functions, the three helpers, case semantics, adapter checklist |
| `sdk/spec/DECISIONS.md` | 192 | Seven rulings, each with the two implementations' behaviour, the evidence, and the impact |
| `sdk/spec/DECOMPOSITION.md` | 256 | How the core was cut into modules and why each boundary sits where it does |
| `sdk/spec/REFACTOR-PLAN.md` | 391 | The refactor that moved both hosts onto the SDK, file by file |
| `sdk/spec/mount-plan.schema.json` | — | The single structural truth for `MountPlan` |
| `sdk/spec/cases/*.json` | 10 files | 120 cases in 10 groups |
| `sdk/cep-sdk-ts/` | 4947 | `index.js` is the only entry point an adapter should import |
| `sdk/cep-sdk-py/cep_sdk_py/` | 4965 | Same surface, snake_case names |

The case groups and their sizes: `prompt-assembly` 15, `channel-dispatch` 23, `server-aggregation` 9, `argument-merge` 10, `argument-filter` 10, `strip-declarative` 3, `allowlist` 7, `ledger-record` 12, `profile-validation` 5, `shared-helpers` 26.

## 7. Verification

Four make targets. Run them before you trust any adapter, including your own:

| Target | What it runs | Measured result |
| --- | --- | --- |
| `make sdk-verify` | 160 contract cases + 80 IO tests (Node) | 160 passed / 80 tests, 80 pass, 0 fail |
| `make sdk-py-verify` | 160 contract cases + 119 pytest + the differential segments | 160 passed / 119 passed / five segments identical |
| `make sdk-cases` | Contract cases only, both sides, with a case-count floor of 120 | fails if the count drops below 120 |
| `make sdk-diff` | The differential test (A/B/C/D) | 42 / 240 / 5 / 468 all byte-identical |

The case-count floors (`SDK_MIN_CASES ?= 120`, `SDK_MIN_TESTS ?= 65`) exist because the most common failure mode of a suite is not a red test — it is a suite that silently stopped reading its input and reports 0 failures over 0 cases. A green run with a suspiciously low count fails the target instead.

`make sdk-diff` needs Node 20+ on `PATH` (or `CEP_NODE`), because it shells out to the TypeScript side; the Python-side tests and cases do not.

To iterate on one group while you are debugging an adapter, run the harness directly instead of the make target — both sides accept the same `--group` flag:

```bash
cd sdk/ts && node scripts/run-cases.mjs --group shared-helpers     # 26 cases, this group only
cd sdk/py && python scripts/run_cases.py --group shared-helpers
```

When a case fails, the harness prints the case id, the input and the diff against `expect`. Note the comparison is a **subset** assertion: only the keys present in `expect` are compared, which is what keeps each case readable — and it is also why an empty `expect` is rejected outright rather than passed (§1.6 of `API.md`): an empty subset matches everything, so an empty `expect` is a test that can never fail.

## 8. What the SDK does not buy you

A fourth host is **450~600 non-comment lines**, not 200. The original target in `API.md` §5 said 100~200 and that target was wrong. Measured against the AgentScope adapter (557 non-comment lines), the cost breaks down as:

| Part | Lines | Shareable? |
| --- | --- | --- |
| MCP configuration translation | 126 | no — every host has a different config shape |
| Orchestration (mount / agent / invoke / record / selfcheck) | 139 | no |
| Fetch the Profile and mount it | 60 | partly |
| Ledger | 53 | partly |
| Argument middleware | 47 | partly (depends on whether the host has middleware) |
| Message traversal + evidence extraction | 30 | `source_uri` extraction stays host-side |
| Paths, facade, errors | 102 | no |

The range depends on two things: whether the host ships a permission context (saves ~50 lines) and whether it has a "tool is a function" execution form (saves ~40 lines). AgentScope is the most expensive of the three because it has no "tools only" runtime shape — you have to build an agent — and because its schema validation runs *before* middleware.

Host sizes after the refactor, non-comment lines, same counting rule for all three. Provenance: these are the figures recorded after the refactor (in the project plan and in `runtime/agentscope/README.md`). `runtime/` (2218) and `runtime/agentscope/` (557) reproduce exactly under the counting rule — non-blank, non-comment, tests excluded; `runtime/claude/` is under active edit in the working tree, so expect its number to move:

| Host | Lines | Note |
| --- | --- | --- |
| `runtime/` (DSH) | 2218 | includes scene resolution, CEP client, capability layer |
| `runtime/claude/` | 989 | includes a local Profile client the SDK now replaces |
| `runtime/agentscope/` | 557 | excludes the 85-line scripted model used as a test double |

The three helpers moved into the SDK removed very few lines — AgentScope went from 592 to 557, DSH from 2221 to 2218, Claude from 1006 to 989. That is the honest measurement, and it is the point: **the SDK's value is not the lines it removes, it is the divergences it removes.** What it removes is the second, third and fourth chance to get the block array, the bare name and the default arguments wrong.

Known gaps, recorded in `DECISIONS.md` rather than hidden:

| Gap | Impact today |
| --- | --- |
| `cliTools[].argsTemplate` accepts only the string form | none in this repo: no Provider uses the cli channel |
| Scene resolution (`intent_rules`) still lives in the DSH adapter | one real Profile field read remains in `runtime/src/scene-resolver.js`; scheduled for a later round |
| `pathRoots: {}` throws instead of meaning "no anchoring" | pass no `pathRoots` key at all, or map every hint the Profile uses; see the adapter guide §2 |
| `enable_tools` in AgentScope does not block `get_tool` | the adapter registers only allowlisted tools and re-checks at the direct-call entry; documented in that adapter |

## 9. Where to go next

| If you need to… | Read |
| --- | --- |
| wire a host, start to finish | [ADAPTER_GUIDE.md](ADAPTER_GUIDE.md) — seven steps, an acceptance checklist, and the pitfalls that were actually hit |
| decide whether your behaviour or the contract is wrong | `sdk/spec/API.md` §3 per function, and `sdk/spec/cases/*.json` for the exact input/expect pair |
| understand why a rule exists | `sdk/spec/DECISIONS.md` — every ruling lists both implementations' behaviour first, so you can tell a bug from a design choice |
| look up what a field means | `sdk/spec/mount-plan.schema.json` — the only structural truth |
| see how the refactor reached this shape | `sdk/spec/REFACTOR-PLAN.md` (file by file) and `sdk/spec/DECOMPOSITION.md` (why the module boundaries sit where they do) |

Two conventions you will meet while reading the sources, both deliberate:

- Comments and error messages are Chinese with full-width punctuation; identifiers are English. The contract's error text is part of the contract, so it is quoted verbatim in the cases.
- No template literals and no backticks in the SDK sources. That keeps the sources greppable and keeps error text free of interpolation surprises when a value contains a quote.
