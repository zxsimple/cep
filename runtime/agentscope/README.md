# CEP AgentScope Runtime (runtime/agentscope)

**English** | [中文](README.zh-CN.md)

A CEP host adapter built on **AgentScope 2.0.13**. It translates the mount plan (`MountPlan`) that CEP
hands down into AgentScope's MCP wiring, permission rules and toolkit, then writes one ledger record per
turn. The contract of that representation lives in `sdk/spec/`; this package does not re-explain its design.

- Language / deps: Python 3.12 + `agentscope==2.0.13` + the in-repo `sdk/cep-sdk-py` (import name `cep_sdk_py`)
- Source: **11 `.py` files, 1499 lines total**; **791 lines** after dropping blank lines, full-line
  comments and docstrings (85 of those lines are the `scripted_model.py` test double, leaving 1414 / 744)
- Tests: **84 pytest cases** (78 passed + 6 skipped when node is missing); an 11-step demo script
- Occurrences of Profile structural field names: **0**
- Profile keys read directly: **1** (the ledger needs each tool's `constraints` and `authz`, see section 7)

**Multi-turn conversation:** `create_agent(..., keep_history=True)` reuses the previous Agent and
its `AgentState.context`, so the second turn's `reply()` can see what the first one said. The
default `False` keeps the old "one assembly, one conversation" semantics — a batch-style
one-question-one-answer should not carry the previous turn's history. A scene switch
(`attach_context`) and `close()` both invalidate the cache, so an old Agent can never be reused
across scenes. On reuse the argument middleware's `{task}` is retargeted to this turn's text,
otherwise default arguments would still be filled from the previous question. Seven cases in
`tests/test_multiturn.py` lock this down.

---

## 1. Install

AgentScope needs its own virtualenv (the repo's service virtualenv does not have it):

```bash
python3 -m venv /tmp/as-venv
/tmp/as-venv/bin/python -m pip install agentscope==2.0.13 pytest
```

Two more prerequisites for the full path: node on `PATH` (the MCP server is a Node process) and a
running CEP service (that is where the Profile comes from):

```bash
# terminal 1: the CEP service
cd <repo> && make api            # listens on 127.0.0.1:8010

# terminal 2: node must be on PATH
export PATH=<node dir>:$PATH && node -v
```

This package is not published to any index; it references the in-repo `sdk/cep-sdk-py` through
`PYTHONPATH`. The demo and test scripts build that path themselves, so you only need it for manual
imports:

```bash
export PYTHONPATH=<repo>/sdk/cep-sdk-py:<repo>/runtime/agentscope
```

## 2. Run

```bash
# 1) demo: really connects to MCP, really calls tools, really gets evidence; no LLM involved
/tmp/as-venv/bin/python runtime/agentscope/scripts/demo.py

# 2) tests: 84 cases (6 spawn a Node subprocess; they skip when node is absent or CEP is unreachable)
cd runtime/agentscope && /tmp/as-venv/bin/python -m pytest
```

Equivalent make targets (`AS_PYTHON` must point at an interpreter that has both pytest and agentscope):

```bash
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-test   # 84 passed, guard floor 84
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-demo
```

### Interactive chat (`make agentscope-chat`)

The demo runs one turn and exits; for conversation use:

```bash
export DEEPSEEK_API_KEY=...        # or OPENAI_API_KEY / ANTHROPIC_API_KEY
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-chat
```

It mounts the Profile once, then reads stdin line by line; each turn calls
`create_agent(keep_history=True)` and reuses the same Agent, so the second turn can see what the
first one said. The default provider is inferred from the environment (`DEEPSEEK_API_KEY`
first); override with `AGENTSCOPE_PROVIDER` / `AGENTSCOPE_MODEL` / `AGENTSCOPE_API_KEY` /
`AGENTSCOPE_BASE_URL`. Commands: `/help`, `/new` (drop history, new session), `/session`,
`/exit` (`/quit`).

Without model credentials, the scripted test double can verify the chat loop (no LLM, wiring
only):

```bash
cd runtime/agentscope && /tmp/as-venv/bin/python scripts/chat.py --scripted
# or through make: make AS_PYTHON=/tmp/as-venv/bin/python agentscope-chat CHAT_ARGS=--scripted
```

### What success looks like

The demo has 11 steps and every step is an assertion:

- Exit code `0`: everything passed, and the last line reads
  `演示结论：Profile 经中间表示挂进 AgentScope，工具真实被调用，证据带 source_uri 回到对话。`
- Exit code `2`: the environment is not enough (agentscope missing, no node on `PATH`, CEP
  unreachable and no local cache). It prints a plain-language reason, not a stack trace.
- Any other non-zero code: an assertion in one step failed.

When CEP is unreachable but a local Profile cache exists for the scene, the demo continues on the
offline fallback and `Profile 来源` shows `offline_cache`. When CEP is reachable it is `network`
(first fetch) or `revalidated` (ETag revalidation).

For the tests, success is `84 passed`. Remove node from `PATH` and run the same command and you get
`78 passed, 6 skipped` — the skipped ones are exactly the 6 that spawn a Node subprocess, not
silently passing tests.

Below is real output from 2026-12-14 (trimmed; absolute paths elided):

```
[1/11] 环境事实
agentscope 版本：2.0.13

[2/11] 取 Profile（CEP）
Profile 来源：revalidated  场景：timeliness-analysis
systemPrompt 行数：271

[5/11] AgentScope 连上 MCP，工具名与白名单逐字比对
list_tools：["mcp__metric_platform__query_metric", "mcp__metric_platform__query_ontology", "mcp__metric_platform__search_kb"]
结论：AgentScope 的工具命名与 ours 逐字相同，白名单不需要二次翻译。

[6/11] 直调工具（参数合并 + 按 schema 过滤）
实际发出的参数：{"definition_version": "v2.3", "measure": "转运时效"}
证据地址：["metric://sf/timeliness/transfer@v2.3"]

[8/11] 白名单拒绝（默认拒绝，不降级）
预期内的拒绝：工具 mcp__metric_platform__drop_table 不在本场景的 Profile 工具清单里

[9/11] 完整 Agent 回合（脚本化模型驱动，不接 LLM）
模型调用轮次：2
工具结果里的证据：["onto://logistics/sc/transfer-nodes@v1.9#humen", "onto://logistics/sc/region@v1.9#south-china"]

[11/11] 解耦自检
通过 no_context_refetch_after_mount：挂载后新增上下文请求 0 次（允许 0 次）
通过 constraints_localized：全部工具的约束已随 Profile 下发
decoupled=True  requestCount=1
```

The ledger lands under the isolated home as `manifests/YYYY-MM-DD/<manifest_id>.jsonl`. The
isolated home defaults to `<repo>/.cep-runtime/agentscope-runtime` (override with
`CEP_AGENTSCOPE_HOME`); the demo script pins it to `runtime/agentscope/.cep-runtime`. Neither goes
into version control, and neither touches the repo-root `var/`.

## 3. Layout and module responsibilities

| File | Lines | Responsibility |
| --- | --- | --- |
| `runtime_agentscope/__init__.py` | 86 | Facade: the only public entry point, also lists what this package takes from cep-sdk-py and from AgentScope |
| `runtime_agentscope/paths.py` | 79 | Derives code root, isolated home, node executable and root-hint mapping from its own location |
| `runtime_agentscope/mount.py` | 123 | Fetch Profile → compile mount plan → load Skill bodies → compose systemPrompt |
| `runtime_agentscope/mcp_mount.py` | 234 | mcpServers → `StdioMCPConfig` / `HttpMCPConfig`; allowlist → `enable_tools` and permission rules; tool-name splitting; gate |
| `runtime_agentscope/arguments.py` | 129 | Default-argument merge, schema filtering, required-key relaxation, `on_tool_call` middleware |
| `runtime_agentscope/results.py` | 76 | Walk `tool_result` blocks in messages, extract `source_uri` evidence |
| `runtime_agentscope/ledger.py` | 110 | Ledger record (holds the single Profile read) and writing it to disk |
| `runtime_agentscope/scene_tracker.py` | 102 | Session-side scene memory: adopt on a hit, reuse the previous one on a miss, and log warnings |
| `runtime_agentscope/runtime.py` | 438 | Orchestration: mount / scene / agent / invoke / record / selfcheck / close |
| `runtime_agentscope/errors.py` | 37 | Two host-side error types (with `code` and `allow_continue`) |
| `runtime_agentscope/scripted_model.py` | 85 | **Test double**: a `ChatModelBase` implementation that is not an LLM and drives one scripted turn |
| `scripts/demo.py` | 229 | The 11-step demo, every step an assertion |
| `scripts/chat.py` | 267 | Interactive multi-turn chat: read stdin, reuse the Agent with `keep_history=True` |
| `tests/*.py` | 1679 | 84 pytest cases (including `conftest.py` at 214 lines) |

The 11 source files total 1499 lines; tests and demo are outside that figure and listed separately.

## 4. Line counts: same ruler against the other two hosts

One ruler for all three, and both columns stated explicitly:

- **Total**: `wc -l`, including comments, docs and blank lines.
- **Code lines**: blank lines, full-line comments (Python `#`, JS `//` and whole `/* … */` blocks)
  and documentation blocks (Python docstrings, JS JSDoc continuation lines) removed. One script
  measured all three trees, and all four buckets add back up to the total in each case.

| Adapter | Files | Total | Code lines |
| --- | --- | --- | --- |
| `runtime/dsh/src` | 9 `.js` | 3241 | 2077 |
| `runtime/claude/src` | 9 `.js` | 1822 | 1152 |
| **`runtime/agentscope/runtime_agentscope`** | **11 `.py`** | **1499** | **791** |

The third host is 18% smaller than the Claude host in total lines and 32% smaller in code lines;
against the DSH host it is 55% smaller in total lines and 63% smaller in code lines. Excluding the
85-line test double gives 1414 / 744, and the conclusion does not change.

Module-for-module on the same ruler (only responsibilities that line up on both sides):

| Responsibility | AgentScope | Claude |
| --- | --- | --- |
| MCP wiring and permissions | `mcp_mount.py` 234 | `mcp-mount.js` 412 |
| Runtime orchestration | `runtime.py` 438 | `runtime.js` 699 |
| Ledger | `ledger.py` 110 | `manifest-ledger.js` 127 |
| Path derivation | `paths.py` 79 | `paths.js` 80 |
| Scene memory | `scene_tracker.py` 102 | `scene-tracker.js` 87 |
| Entry point | `__init__.py` 86 | `index.js` 87 |

Comment and documentation share is comparable across the three hosts (31% / 32% / 29%), so it does not
explain this host's line count; the gap is the assembly layer the runtime has to build for itself.

## 5. Profile field-name self-check

An adapter should not know Profile's section structure. A grep pins this down:

```bash
grep -oE '\b(stable_sections|channel_config|spec_hash|profile_name|intent_rules|schema_version|root_hint)\b' \
  runtime/agentscope/runtime_agentscope/*.py | wc -l
# 0
```

- Structural fields (`stable_sections`, `channel_config`, `spec_hash`, `profile_name`,
  `intent_rules`, `schema_version`, the `root_hint` root token): **0 hits** in the source
  directory, and they do not appear in comments or docs either.
- The same grep over the whole package (including `tests/`) yields 45 hits, **all in tests**:
  `conftest.py` builds Profile fixtures, `test_no_profile_fields.py` is the guard assertion itself,
  and `test_mount.py` / `test_scene.py` carry input data. The source directory is still 0.
- The one place a Profile key is read directly: `profile.get('tools')` in `ledger.py`, **once**;
  the reason is in section 7.
- A near miss: `merged_providers` is a ledger field (`decisions.mount`), not a Profile field, so the
  word-boundary grep does not misjudge it.

This is not left to human memory: `tests/test_no_profile_fields.py` turns it into an assertion, and
also locks down three repo rules — no hardcoded `/Users/...`, no backticks in code files, and no
second local implementation of an adapter helper.

## 6. How it really differs from the other two hosts

| Dimension | DSH (`runtime/dsh`) | Claude (`runtime/claude`) | AgentScope (this package) |
| --- | --- | --- | --- |
| systemPrompt | registered in sections via `section()` | one whole string | one whole string (`Agent.system_prompt`) |
| MCP wiring | `ctx.tools.register` | `options.mcpServers` | `MCPClient` + `StdioMCPConfig` / `HttpMCPConfig` |
| Tool registration | kernel | SDK mounts them itself | `Toolkit.add_tool(MCPTool)` (**a coroutine**; forget to await it and you silently get 0 tools) |
| Tool naming | `mcp__server__tool` | same | same, **measured byte-for-byte identical**, zero allowlist translation |
| Where the allowlist lands | four layers | four layers (different host shape) | three layers (`enable_tools` / `PermissionContext.allow_rules` / explicit gate) |
| Default deny | yes | yes | yes: `PermissionMode.DONT_ASK` plus allow rules for the allowlist only |
| Argument rewrite point | `selectArguments` | `canUseTool` (the args are a copy, so the call cannot be changed) | `ToolMiddlewareBase.on_tool_call` (can change them, but **validation runs before it**) |
| Result shape | plain object | `tool_result` | `ToolChunk.content` block list; `tool_result.output` block list (one level deeper) |
| Success criterion | response body | response body | **`state` cannot be trusted**: on the final chunk `is_last` is true while `state` is still `running`; `state` inside the block is `success` |
| Skill bodies | injected into a stable section | injected whole | injected whole (AgentScope has a native skill mechanism; not used, because using it would make the third host behave differently from the other two) |
| LLM | built into the kernel | built into the SDK | **must be injected by the caller**; no credentials, no conversation |
| Scene memory | built into the host | `scene-tracker.js` | `scene_tracker.py` (resolution in the SDK, bookkeeping here) |

Tool naming is the hard evidence that the intermediate representation is neutral:
`allowed_tools_by_server()` groups the allowlist by server name in 8 lines, translating not a single
character. Endpoint aggregation, server-name sanitisation, path anchoring and the minimal env set are
likewise done in the SDK; the adapter only moves fields around.

## 7. Where the intermediate representation does not reach

1. **The ledger needs each tool's `constraints` and `authz`, and `MountPlan` does not carry them.**
   Audit has to answer "which metric definition did this turn use", and `tools_supplied` needs
   `constraints` (including measures, require_source_uri) and `authz` (scope, readonly). `MountPlan`
   has only tool names and default arguments, so every host has to go back and read the Profile.
   `runtime/claude/src/runtime.js` reads `profile.tools` directly too, which makes this a shared gap
   rather than this host cutting corners. That is why `ledger.py` here keeps that one read.

2. **Argument rewriting has no common landing point, so host differences become behaviour differences.**
   DSH does it in `selectArguments`, Claude in `canUseTool`, this package in `on_tool_call` — three
   different moments. AgentScope is the strictest: the Agent validates against `inputSchema` before
   the call and, on a missing required key, produces an error `tool_result` straight away, so the
   middleware never runs. This package therefore does one extra step — strip from `required` the keys
   the scene has already fixed (`effective_input_schema`) — which means the same Profile yields a
   different required-key set on each of the three hosts.

3. **Evidence-address extraction is not unified yet.** Text extraction is
   (`extract_tool_result_text`), leaving `results.py` here with only message walking and the
   minimal `scheme://` criterion; the Claude side still has an equivalent implementation of its own.

4. **`MountPlan` keeps no trace of Provider merging.** The Claude host's ledger has `mergedProviders`,
   while the mount plan aggregates by endpoint and no longer retains merge relationships. This package's
   `decisions.mount.merged_providers` is always an empty array — honestly empty, not invented completeness.

## 8. Why no real LLM was run

There are no model credentials at hand, and what this round had to prove is the chain, not model
capability:

- The Profile was fetched, the mount plan computed correctly, MCP connected, tools actually called,
  and the `source_uri` in the results actually made it back into the next turn's context — none of
  that depends on which model is used.
- Validating only "tool registration succeeded" would miss three things: the Agent really emitting a
  `tool_call`, tool results entering the context, and the evidence being readable. So the demo drives
  the whole turn with an 85-line `ScriptedChatModel` (a `ChatModelBase` subclass): the first round
  emits one tool call, the second round repeats the evidence addresses from the tool results.

It is a **test double, not a capability claim**: it does not reason or generalise, it follows a
script. To use a real model, the only change is swapping `ScriptedChatModel` for any `ChatModelBase`
implementation; the rest of the runtime stays as is.

## 9. AgentScope 2.0.13 pitfalls (all measured)

1. **The docs site is v1.0, a whole generation off**: `StdIOStatefulClient` / `HttpStatefulClient` do
   not exist in the PyPI 2.0.13 package; `agentscope.mcp` exports only `MCPClient`, `StdioMCPConfig`
   and `HttpMCPConfig`.
2. **`Toolkit.add_tool` and `Toolkit.get_tool` are both coroutines.** Calling them synchronously
   raises nothing; it emits a "coroutine was never awaited" warning and you end up with zero tools
   registered.
3. **`list_tools` gives full names, `get_tool` wants bare names**: the `mcp__server__tool` versus `tool`
   asymmetry. Only scanning back to the last double underscore handles four-segment names from colliding
   endpoints (`mcp__a_b__cafa3589__tool_b`); the splitting rule lives in the SDK's `isToolAllowed`.
4. **`ToolChunk.content` is a block list** (`List[TextBlock | DataBlock]`): treating it as a string
   yields a zero-length result. Text extraction must walk it and take only `type == 'text'` entries; a
   `tool_result` block's text is nested deeper in `output`. This now lives in `extractToolResultText`.
5. **`state` cannot be trusted**: on the final chunk `is_last` is true while `state` is still
   `running`; the `state` on the block is the real `success`.
6. **`enable_tools` only affects `list_tools`, it cannot stop `get_tool`**: a filtered name still resolves
   from the full cache. It is not a security boundary, hence the extra `assert_tool_allowed`; the decision
   calls the SDK's `isToolAllowed` and passes the reason through verbatim, so host and SDK never disagree.
7. **Agent validation happens before the call**: a missing required key produces an error result with
   no chance for the middleware to run (see section 7, item 2).
8. **A self-built model must carry a `formatter`**: during the prepend stage the Agent reads
   `model.formatter.supported_input_media_types`, and without it you get an `AttributeError`.
9. **MCP tools must be given permission rules**: without them the call becomes "waiting for
   authorisation", which in an unattended runtime means hanging. This package uses
   `PermissionMode.DONT_ASK` plus allowlist allow rules, turning "waiting for confirmation" into
   "denied by default".
10. **A private field outside `Toolkit.add_tool`**: `MCPClient.get_tool` does not accept
    `middlewares`, so attaching an argument middleware to a tool means writing `tool._middlewares`.
    This is the only place the package touches private API; `attach_middleware` in `runtime.py` and
    its docstring both flag it, and it should be replaced once public API supports it.
