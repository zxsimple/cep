# Minimal CEP Agent Skeleton (minimal-agent)

**English** | [中文](README.zh-CN.md)

A single-file CEP Agent sample with zero npm dependencies and no LLM attached. What it sets out to prove is that **the context and tool chain is connected**, not that **the model answers well**.

Why deliberately no model: model quality and the context chain are two different things. Run them together and one failing makes people misjudge the other — when **the model answers wrong**, is the prompt badly assembled, the tool not mounted, or the model itself no good? This skeleton settles the first two questions independently. Attaching a model is the last step, not the first.

## How to run

Prerequisite: the CEP service is reachable at `CEP_BASE_URL` (default `http://127.0.0.1:8010`). To start it (inside `service/`):

    .venv/bin/python -m uvicorn "cep.api.app:create_app" --factory --port 8010

Then (inside `examples/minimal-agent/`):

    node agent.mjs

No `npm install` needed; it only uses `fetch` + `child_process` + `fs`.

To check that the disk cache works, shut CEP down and run it again:

    node agent.mjs

## What counts as success

Success is not **it finished without an error**. It is being able to point at all five items below in the output:

| Step | Success signal | Actual output excerpt |
| --- | --- | --- |
| 1 Fetch Profile | `来源=network(200)` (first run) or `来源=revalidated(304)` (cached) | `ETag="sha256:d165121ea19e0cfbc2bcb41e307f29bcbd0737f243eadf65c68b9cc0eb878677"` |
| 2 Translation channels | The number of ingest endpoints is 1 and all three tools land on it; the Skill body made it into the prompt | `MCP 接入端点=1 个：metric_platform`、`Skill 指引已注入稳定段：1 份，正文 7523 字符` |
| 3 MCP handshake | `initialize 成功` + `tools/list` returns 3 tools | `serverInfo={"name":"cep-mcp-server","version":"0.1.0"}` |
| 4 Call a tool | The arguments carry `definition_version`; the output has at least one 「来源」 line | `入参={"measure":"转运时效","definition_version":"v2.3"}`、`带「来源」标记的行=1 条` |
| 5 Write the ledger | The on-disk path exists, `outcome=success` | `.agent-cache/manifests/2026-12-09/manifest_….jsonl（1812 字节）` |

The offline run (item 3) shows a different combination. That is success too — success at a different thing:

    [warn] CEP 不可达，已降级使用本地缓存（缓存时刻 …）。
    来源=offline_cache
    initialize 成功：… tools/list 返回 3 个工具：query_metric、query_ontology、search_kb
    isError=true：工具执行了，但没拿到证据。
    带「来源」标记的行=0 条（注意：没有来源标记说明这条证据不可引用）
    manifest_id=manifest_…  outcome=degraded

What that proves is that the cache is enough to start, the metric version is right, and the tool list is right — **not** that data can still be fetched offline. All three Providers in this repo point at the same `mcp-server`, which reads CEP fixtures internally, so when CEP is fully down data fetching necessarily fails.

## Exit codes

| Code | Meaning | What to do |
| --- | --- | --- |
| 0 | All five steps passed | — |
| 3 | Mounting worked but no data came back (`tools/call` returned `isError`) | Check Provider / CEP availability; do not change the mounting code |
| 1 | A real error (cannot fetch the Profile and there is no cache, scene does not exist, insufficient scope, unrecognised shape) | Fix the configuration per the hint on stderr |

Keeping `3` separate from `1` is deliberate: the former means go check the data source, the latter means go fix the configuration. Collapsing them into one code starts people looking in the wrong direction.

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `CEP_BASE_URL` | `http://127.0.0.1:8010` | CEP service address |
| `CEP_PRINCIPAL` | `sub:u-minimal-agent@sf` | Principal reference, written into `X-CEP-Principal` |
| `CEP_SCOPES` | `metric:read:sc,ontology:read:logistics,rag:read:kb` | Capability-domain scopes, comma-separated; **set it to an empty string explicitly** to reproduce the zero-capability-domain rejection |
| `CEP_SCENE` | `timeliness-analysis` | Scene name |
| `CEP_TASK` | `华南区域本周转运时效下降，先确认权威口径` | Raw task text for this run, used to replace the `{task}` placeholder |
| `CEP_TOOL` | `query_metric` | The tool to call this time (`query_metric` / `query_ontology` / `search_kb`) |
| `CEP_MEASURE` | empty | Explicit metric-name override; empty means use the Profile's `constraints.measure` |

## Which doc section each step maps to

Doc: No. 19, *Agent Developer Guide Built on CEP* (not distributed with the repo; get it from the internal knowledge base)

| Section in `agent.mjs` | Doc section |
| --- | --- |
| `fetchProfile` / `readProfileCache` / `fallbackToCache` | §3 Step 1: ETag conditional request + disk cache + offline fallback |
| `buildSystemPrompt` | §3 Step 2: stable section + tool list + metric constraints |
| `buildMountPlan` / `toServerConfig` / `resolveServerPaths` / `sanitizeServerName` | §3 Step 3: channel → host capability |
| Allowlist names (`mcp__<server>__<tool>`) and the skip warning | §3 Step 4: tool allowlist |
| `buildArguments` | §3 Step 5: `argument_defaults` merge + `{task}` substitution |
| `createMcpClient` / `extractToolText` | §3 Step 6: run one turn; how to read messages and results |
| `buildLedgerRecord` / `appendLedger` | §3 Step 7: land the local JSONL first |
| The acceptance method for the five steps | §3 Step 8: self-check that nothing goes back to CEP after mounting |

## What appears in the directory after a run

`.agent-cache/` is entirely runtime output and is excluded by `.gitignore`:

    .agent-cache/
      profile.json                               ← Profile disk cache (etag and cached_at)
      system-prompt.md                           ← the assembled systemPrompt, ready for any SDK
      manifests/YYYY-MM-DD/<manifest_id>.jsonl   ← local ledger, fields aligned with CEP's Manifest one for one

To attach a model: use the contents of `system-prompt.md` as the system prompt and hand the allowlisted `mcp__<server>__<tool>` to the host's MCP client. The chain does not need to change.

## Common failures

| Symptom | Cause | What to do |
| --- | --- | --- |
| `CEP 不可达，且本地没有 Profile 缓存` | The service is not running, and a Profile has never been fetched successfully | Start CEP and run it again to build the cache |
| `404 PROFILE_NOT_FOUND` | The scene name does not exist | Point `CEP_SCENE` at a scene that is installed |
| `403 PERMISSION_DENIED` | Zero capability domains | Pass the scopes the scene needs via `CEP_SCOPES` |
| `401 AUTH_INVALID` | Missing principal | Pass `sub:u-xxx@sf` via `CEP_PRINCIPAL` |
| `MCP 子进程起不来` | `command` is not on PATH | The skeleton resolves `node` to the current process's interpreter; any other command you must make executable yourself |
| `tools/call 返回 isError` | The Provider side failed to fetch data (common cause: CEP unreachable) | This is `3`, not `1`: the assembly is fine, go check the data source |
