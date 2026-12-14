# cep-sdk-py

**English** | [中文](README.zh-CN.md)

The Python implementation of the CEP SDK contract. It produces the same output as [`cep-sdk-ts`](../cep-sdk-ts/) from the same input, and that equality is enforced by a differential test rather than assumed.

Directory name is `cep-sdk-py` (the distribution name). The import name is `cep_sdk_py`, because Python identifiers cannot contain hyphens — the same split you see in `pytorch-lightning` / `pytorch_lightning`.

Requires Python 3.10 or newer. The only runtime dependency is `pyyaml`.

## What it turns into what

    Profile (compiled by CEP)  ->  MountPlan (host-neutral)

A `Profile` is what the CEP service compiles from a Spec. A `MountPlan` says how to mount that Profile into whatever agent host you are using: which MCP servers to start, which tools to allow, what system prompt to inject, which arguments to pre-fill.

Everything host-specific stops here.

## Using it

Not published. Add the package directory to `sys.path` and import the module:

```python
import sys
sys.path.insert(0, 'sdk/cep-sdk-py')
import cep_sdk_py as sdk
```

## The API

Seven core functions:

| Function | What it does |
| --- | --- |
| `fetch_profile(opts)` | Fetch a Profile with ETag revalidation, a disk cache, and offline fallback |
| `build_mount_plan(profile, opts)` | Compile a Profile into a MountPlan. Pure |
| `merge_tool_arguments(tool, call_args, ctx)` | Merge scenario defaults with this call's arguments, substitute `{task}` |
| `filter_arguments(input_schema, constraints)` | Keep only what the tool schema accepts |
| `build_allowlist(plan)` | Derive the tool allowlist |
| `build_ledger_record(input)` | Shape one ledger record |
| `check_decoupled(runtime)` | Assert the runtime stopped calling back after mount |

Three adapter helpers, so each host does not reimplement them:

| Function | What it does |
| --- | --- |
| `is_tool_allowed(plan, name)` | Allowlist gate. Accepts full and bare names, denies by default |
| `tool_argument_view(plan, name)` | Presents merged defaults in the shape `merge_tool_arguments` expects |
| `extract_tool_result_text(value)` | Pull text out of a tool result, whatever shape the host returned |

Scene resolution:

| Function | What it does |
| --- | --- |
| `normalize_intent_rules(rules)` | Validate and normalize rules from a Profile |
| `match_intent(task, rules)` | Deterministic match; `None` when nothing hits |
| `resolve_scene(input)` | Match, plus reuse-last-scene and default-scene fallbacks |
| `intent_rules_of(profile)` | Read the rules out of a Profile |

Channel executors:

| Function | What it does |
| --- | --- |
| `create_mcp_channel(opts)` | MCP client over stdio and HTTP, with connection reuse |
| `create_cli_channel(opts)` | Runs a declared command with a template |

Also exported: `canonical_json`, `content_digest`, `fingerprint8` (the digest functions, byte-identical to the TypeScript implementation), the ledger writer, and the error types.

## Minimal use

```python
import cep_sdk_py as sdk

plan = sdk.build_mount_plan(profile, {
    'pathRoots': {'cep': '/srv/cep'},
    'nodeExecutable': '/usr/bin/node',
    'providerEnv': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
    'hostSupportsCli': False,
})

plan['mcpServers']      # what to start
plan['allowedTools']    # what the model may call
plan['systemPrompt']    # what to inject
plan['stableSections']  # same content, kept as sections
plan['warnings']        # things that will not work, said out loud
```

`build_mount_plan` is pure: no disk, no network, no clock, no `os.environ`. Every environment fact comes in through `opts`. This is what lets it agree with the TypeScript implementation byte for byte.

`fetch_profile`, `build_ledger_record` without injected ids, and `check_decoupled` are the exceptions — they do real work. See `../spec/API.md` §1.1.

Note the naming split: the plan's keys stay camelCase (`mcpServers`, `allowedTools`, `pathRoots`), because the plan is the shared wire format between the two implementations. Only function names are snake_case. Mixing this up is the most common mistake when porting an adapter between languages.

## The four traps this implementation had to match

These are not style choices. Getting any of them wrong makes the two implementations disagree on digests:

| Trap | JavaScript | Python default | Must emit |
| --- | --- | --- | --- |
| Exponent form | `1e-7` | `1e-07` | `1e-7` |
| Integral floats | `100` | `100.0` | `100` |
| Negative zero | `0` | `-0.0` | `0` |
| Key ordering | UTF-16 code units | Unicode code points | UTF-16 |

The ordering one is the dangerous one: outside the BMP the two orders are exactly inverted, so a document with an emoji key digests differently in each language. `canonical.py` sorts by UTF-16 code units to match.

## Verify

From the repository root:

    make sdk-py-cases    # 160 contract cases
    make sdk-py-test     # 119 unit tests
    make sdk-diff        # differential test against cep-sdk-ts

Or from this directory:

    python scripts/run_cases.py
    python -m pytest tests
    python scripts/diff_against_ts.py

Passing the contract cases means this implementation matches the contract. It does not by itself mean the two implementations agree — only `diff_against_ts.py` checks that, over boundary inputs, random nested documents, real Profile plans, the adapter helpers, and scene resolution.

## What this package does not do

- **No LLM.** It prepares context and tools; it never calls a model.
- **No host configuration.** It produces a MountPlan, not a Toolkit or an `options.mcpServers` dict. Translating the plan is the adapter's job.
- **No prefetching.** It says which tools exist and what constraints they carry. Business data is fetched by the agent, through the tools, when it needs them.

For the contract, read `../spec/API.md`. For the rulings behind the less obvious behaviours, read `../spec/DECISIONS.md`. For how to build an adapter on top, read `../ADAPTER_GUIDE.md`.
