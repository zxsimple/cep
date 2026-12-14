# cep-sdk-ts

**English** | [中文](README.zh-CN.md)

The TypeScript implementation of the CEP SDK contract.

Plain ESM JavaScript. Zero runtime dependencies, no build step, Node 20 or newer. The directory is named `cep-sdk-ts` because it is the TypeScript-side implementation, not because the sources are `.ts` — they are `.js` and run as-is.

## What it turns into what

    Profile (compiled by CEP)  ->  MountPlan (host-neutral)

A `Profile` is what the CEP service compiles from a Spec. A `MountPlan` says how to mount that Profile into whatever agent host you are using: which MCP servers to start, which tools to allow, what system prompt to inject, which arguments to pre-fill.

Everything host-specific stops here. Two hosts can consume the same plan and mount it differently.

## Using it

This package is part of the repository and is not published to a registry. Import it by path:

```js
import { buildMountPlan, isToolAllowed, extractToolResultText } from '../../../sdk/cep-sdk-ts/index.js'
```

The `package.json` name is `@cep/cep-sdk-ts` if you wire it into a workspace.

## The API

Seven core functions:

| Function | What it does |
| --- | --- |
| `fetchProfile(opts)` | Fetch a Profile with ETag revalidation, a disk cache, and offline fallback |
| `buildMountPlan(profile, opts)` | Compile a Profile into a MountPlan. Pure |
| `mergeToolArguments(tool, callArgs, ctx)` | Merge scenario defaults with this call's arguments, substitute `{task}` |
| `filterArguments(inputSchema, constraints)` | Keep only what the tool schema accepts |
| `buildAllowlist(plan)` | Derive the tool allowlist |
| `buildLedgerRecord(input)` | Shape one ledger record |
| `checkDecoupled(runtime)` | Assert the runtime stopped calling back after mount |

Three adapter helpers, which exist so each host does not reimplement them:

| Function | What it does |
| --- | --- |
| `isToolAllowed(plan, name)` | Allowlist gate. Accepts full and bare names, denies by default |
| `toolArgumentView(plan, name)` | Presents merged defaults in the shape `mergeToolArguments` expects |
| `extractToolResultText(value)` | Pull text out of a tool result, whatever shape the host returned |

Scene resolution, needed by any host that serves more than one scene:

| Function | What it does |
| --- | --- |
| `normalizeIntentRules(rules)` | Validate and normalize rules from a Profile |
| `matchIntent(task, rules)` | Deterministic match; `null` when nothing hits |
| `resolveScene(input)` | Match, plus reuse-last-scene and default-scene fallbacks |
| `intentRulesOf(profile)` | Read the rules out of a Profile |

Channel executors, so a host can actually run what the plan describes:

| Function | What it does |
| --- | --- |
| `createMcpChannel(opts)` | MCP client over stdio and HTTP, with connection reuse |
| `createCliChannel(opts)` | Runs a declared command with a template |

Also exported: `canonicalJson`, `contentDigest`, `fingerprint8` (the digest functions, shared with the Python implementation), the ledger writer, and the error types.

## Minimal use

```js
import { buildMountPlan } from '../../../sdk/cep-sdk-ts/index.js'

const plan = buildMountPlan(profile, {
  pathRoots: { cep: '/srv/cep' },
  nodeExecutable: process.execPath,
  providerEnv: { CEP_BASE_URL: 'http://127.0.0.1:8010' },
  hostSupportsCli: false
})

plan.mcpServers     // what to start
plan.allowedTools   // what the model may call
plan.systemPrompt   // what to inject
plan.stableSections // same content, kept as sections
plan.warnings       // things that will not work, said out loud
```

`buildMountPlan` is pure: no disk, no network, no clock, no `process.env`. Every environment fact comes in through `opts`. That is what lets the Python implementation produce byte-identical output from the same input, and it is why the contract cases can run against both.

`fetchProfile`, `buildLedgerRecord` without injected ids, and `checkDecoupled` are the exceptions — they do real work. See `../spec/API.md` §1.1.

## Verify

From the repository root:

    make sdk-cases    # 160 contract cases
    make sdk-test     # 80 unit tests

Or from this directory:

    node scripts/run-cases.mjs
    node --test test/*.test.mjs

The contract cases come from `../spec/cases/` and are shared with the Python implementation. A passing run here means this implementation matches the contract; it does not by itself mean the two implementations agree. That is what `make sdk-diff` checks.

## What this package does not do

- **No LLM.** It prepares context and tools; it never calls a model.
- **No host configuration.** It produces a `MountPlan`, not `options.mcpServers` or `ctx.tools.register`. Translating the plan is the adapter's job, and it differs per host by design.
- **No prefetching.** It says which tools exist and what constraints they carry. Business data is fetched by the agent, through the tools, when it needs them.

For the contract these functions implement, read `../spec/API.md`. For the rulings behind the less obvious behaviours, read `../spec/DECISIONS.md`. For how to build an adapter on top, read `../ADAPTER_GUIDE.md`.
