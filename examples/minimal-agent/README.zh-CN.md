# 最小 CEP Agent 骨架（minimal-agent）

[English](README.md) | **中文**

一个单文件、零 npm 依赖、不接任何 LLM 的 CEP Agent 样板。它要证明的是「**上下文与工具链路通了**」，不是「模型答得好」。

为什么刻意不接模型：模型质量与上下文链路是两件事。混在一起跑时，一个跑不通就会让人误判另一个也没搭好——「模型答得不对」到底是提示词没拼对、工具没挂上、还是模型本身不行？这个骨架先把前两个问题独立证明掉，接模型是最后一步而不是第一步。

## 怎么跑

前置条件：CEP 服务在 `CEP_BASE_URL`（默认 `http://127.0.0.1:8010`）可访问。启动方式（在 `service/` 下）：

    .venv/bin/python -m uvicorn "cep.api.app:create_app" --factory --port 8010

然后（在 `examples/minimal-agent/` 下）：

    node agent.mjs

不需要 `npm install`，只用 `fetch` + `child_process` + `fs`。

想验证「磁盘缓存能起」，把 CEP 关掉再跑一次：

    node agent.mjs

## 看到什么算成功

成功不是「跑完没报错」，而是下面五条都能在输出里指出来：

| 步骤 | 成功标志 | 真实输出片段 |
| --- | --- | --- |
| 1 拉 Profile | `来源=network(200)`（首次）或 `来源=revalidated(304)`（有缓存） | `ETag="sha256:d165121ea19e0cfbc2bcb41e307f29bcbd0737f243eadf65c68b9cc0eb878677"` |
| 2 翻译通道 | 接入端点数为 1、三个工具都落到它上面；Skill 正文进了提示词 | `MCP 接入端点=1 个：metric_platform`、`Skill 指引已注入稳定段：1 份，正文 7523 字符` |
| 3 MCP 握手 | `initialize 成功` + `tools/list` 返回 3 个工具 | `serverInfo={"name":"cep-mcp-server","version":"0.1.0"}` |
| 4 调工具 | 入参里带 `definition_version`；输出至少一行「来源」 | `入参={"measure":"转运时效","definition_version":"v2.3"}`、`带「来源」标记的行=1 条` |
| 5 写账本 | 落盘路径存在，`outcome=success` | `.agent-cache/manifests/2026-12-09/manifest_….jsonl（1812 字节）` |

离线那次（第 3 条）会看到不一样的组合，那也是成功，只是成功在另一件事上：

    [warn] CEP 不可达，已降级使用本地缓存（缓存时刻 …）。
    来源=offline_cache
    initialize 成功：… tools/list 返回 3 个工具：query_metric、query_ontology、search_kb
    isError=true：工具执行了，但没拿到证据。
    带「来源」标记的行=0 条（注意：没有来源标记说明这条证据不可引用）
    manifest_id=manifest_…  outcome=degraded

它证明的是「缓存保证起得来、口径版本对、工具清单对」，**不是**「离线还能取数」。本仓库三个 Provider 都指向同一个 `mcp-server`，它内部读 CEP 的 fixtures，所以 CEP 全挂时取数必然失败。

## 退出码

| 码 | 含义 | 处置 |
| --- | --- | --- |
| 0 | 五步全通 | — |
| 3 | 装配通了但取数没拿到（`tools/call` 回 `isError`） | 查 Provider／CEP 可用性，不要改装配 |
| 1 | 真错误（拉不到 Profile 且无缓存、场景不存在、scope 不足、结构不认识） | 按 stderr 里的提示改配置 |

把 `3` 与 `1` 分开是刻意的：前者要查数据源，后者要改配置，混成一个码就会让人从错误的方向开始排查。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CEP_BASE_URL` | `http://127.0.0.1:8010` | CEP 服务地址 |
| `CEP_PRINCIPAL` | `sub:u-minimal-agent@sf` | 主体引用，写入 `X-CEP-Principal` |
| `CEP_SCOPES` | `metric:read:sc,ontology:read:logistics,rag:read:kb` | 能力域 scope，逗号分隔；**显式设为空串**可复现「零能力域被拒」 |
| `CEP_SCENE` | `timeliness-analysis` | 场景名 |
| `CEP_TASK` | `华南区域本周转运时效下降，先确认权威口径` | 本轮任务原文，用于替换 `{task}` 占位符 |
| `CEP_TOOL` | `query_metric` | 本次要调的工具（`query_metric`／`query_ontology`／`search_kb`） |
| `CEP_MEASURE` | 空 | 显式覆盖指标名；空表示用 Profile 的 `constraints.measure` |

## 每一步对应文档哪一节

文档：19 号《基于 CEP 实现 Agent 开发者指南》（不随仓库分发，从内部知识库获取）

| `agent.mjs` 里的段落 | 文档章节 |
| --- | --- |
| `fetchProfile` / `readProfileCache` / `fallbackToCache` | §3 Step 1：ETag 条件请求 + 磁盘缓存 + 离线兜底 |
| `buildSystemPrompt` | §3 Step 2：稳定段 + 工具清单 + 口径约束 |
| `buildMountPlan` / `toServerConfig` / `resolveServerPaths` / `sanitizeServerName` | §3 Step 3：channel → 宿主能力 |
| 白名单名（`mcp__<server>__<tool>`）与 skip 告警 | §3 Step 4：工具白名单 |
| `buildArguments` | §3 Step 5：`argument_defaults` 合并 + `{task}` 替换 |
| `createMcpClient` / `extractToolText` | §3 Step 6：执行一轮、消息与结果怎么读 |
| `buildLedgerRecord` / `appendLedger` | §3 Step 7：本地 JSONL 先落盘 |
| 整体五步的「验收方式」 | §3 Step 8：自检「挂载后不再回源」 |

## 跑完之后目录里多了什么

`.agent-cache/` 全部是运行时产物，已在 `.gitignore` 里排除：

    .agent-cache/
      profile.json                               ← Profile 磁盘缓存（含 etag 与 cached_at）
      system-prompt.md                           ← 拼好的 systemPrompt，可直接交给任意 SDK
      manifests/YYYY-MM-DD/<manifest_id>.jsonl   ← 本地账本，字段与 CEP 的 Manifest 逐字段对齐

想接模型：把 `system-prompt.md` 的内容作为 system prompt，把白名单里的 `mcp__<server>__<tool>` 交给宿主的 MCP 客户端，链路不需要改。

## 常见失败

| 提示 | 原因 | 处置 |
| --- | --- | --- |
| `CEP 不可达，且本地没有 Profile 缓存` | 服务没起，且从未成功拉过一次 | 先起 CEP 再跑一次，把缓存建立起来 |
| `404 PROFILE_NOT_FOUND` | 场景名不存在 | 用 `CEP_SCENE` 指定已装载的场景 |
| `403 PERMISSION_DENIED` | 零能力域 | 用 `CEP_SCOPES` 传入场景需要的 scope |
| `401 AUTH_INVALID` | 缺主体 | 用 `CEP_PRINCIPAL` 传 `sub:u-xxx@sf` |
| `MCP 子进程起不来` | `command` 不在 PATH 上 | 骨架会把 `node` 解析成当前进程的解释器；其他命令需自己保证可执行 |
| `tools/call 返回 isError` | Provider 侧取数失败（常见：CEP 不可达） | 这是 `3` 而不是 `1`：装配没问题，去查数据源 |
