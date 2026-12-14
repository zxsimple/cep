# runtime-agentscope：第三个宿主适配器（AgentScope 2.0.13 / cep-sdk-py）

本包是 CEP 的第三个宿主适配器。它存在的目的不是再跑一遍业务，而是回答一个可证伪的问题：

> 我们抽出来的中间表示（MountPlan）到底中立，还是只是「刚好能塞进前两个宿主」？

答案是：**中立到工具名为止，四处没有覆盖**（见文末）。工具名这一条是硬证据——AgentScope
8 行接线就能把 `MountPlan.allowedTools` 直接用成自己的白名单，一个字符都不用翻译。

- 语言 / 依赖：Python 3.12 + `agentscope==2.0.13` + 同仓 `sdk/cep-sdk-py`
- 代码量：**核心 1077 行（非注释 557 行）**，测试 1202 行，演示 228 行
- Profile 结构字段名出现次数：**0**
- 直接用到的 Profile 字段：**1 处**（账本要每个工具的 constraints 与 authz，中间表示没带）

---

## 一、怎么装

AgentScope 需要单独一个虚拟环境（本仓库的 service 虚拟环境里没有它）：

```bash
python3 -m venv /tmp/as-venv
/tmp/as-venv/bin/python -m pip install agentscope==2.0.13 pytest
```

Node 与 CEP 服务是跑通链路的前置条件（MCP server 是 Node 进程，数据来自 CEP）：

```bash
# 终端 1：CEP 服务
cd <repo> && make api            # 监听 127.0.0.1:8010

# 终端 2：确认 node 在 PATH 上
export PATH=<node 目录>:$PATH && node -v
```

本包不发布到索引，用 `PYTHONPATH` 引用同仓的 cep-sdk-py；演示与测试脚本自己拼好了路径，
手工 import 时才需要：

```bash
export PYTHONPATH=<repo>/sdk/cep-sdk-py:<repo>/runtime/agentscope
```

## 二、怎么跑

```bash
# 1) 演示（真连 MCP、真调工具、真拿证据；不接 LLM）
/tmp/as-venv/bin/python runtime/agentscope/scripts/demo.py

# 2) 测试（71 条；其中 6 条真起 Node 子进程，缺 node 或缺 CEP 时跳过并说明原因）
cd runtime/agentscope && /tmp/as-venv/bin/python -m pytest
```

### 看到什么算成功

演示：`0` 全部通过，`2` 环境不足（缺 agentscope、PATH 上没有 node、CEP 不可达且本地无缓存）。
CEP 不可达但本地有 Profile 缓存时按离线回落继续跑，`Profile 来源` 会显示 `offline_cache`。

演示的每一步都是一个断言，任一步不满足就以非零码退出。通过时最后三行是：

```
通过 no_context_refetch_after_mount：挂载后新增上下文请求 0 次（允许 0 次）
通过 constraints_localized：全部工具的约束已随 Profile 下发
decoupled=True  requestCount=1

演示结论：Profile 经中间表示挂进 AgentScope，工具真实被调用，证据带 source_uri 回到对话。
```

关键中间输出（真实运行，2026-12-14）：

```
[5/11] AgentScope 连上 MCP，工具名与白名单逐字比对
list_tools：["mcp__metric_platform__query_metric", "mcp__metric_platform__query_ontology", "mcp__metric_platform__search_kb"]
结论：AgentScope 的工具命名与 ours 逐字相同，白名单不需要二次翻译。

[6/11] 直调工具（参数合并 + 按 schema 过滤）
实际发出的参数：{"definition_version": "v2.3", "measure": "转运时效"}
证据地址：["metric://sf/timeliness/transfer@v2.3"]

[7/11] {task} 占位符替换与声明性约束过滤
实际发出的参数：{"query": "转运时效下降的处置 SOP"}
被丢弃的键：["measures", "valid_from"]
证据地址：["kb://sop/transfer-delay-2024#sec3", "kb://cases/humen-1111-2025", "kb://untrusted/injection-demo"]

[9/11] 完整 Agent 回合（脚本化模型驱动，不接 LLM）
模型调用轮次：2
工具结果里的证据：["onto://logistics/sc/transfer-nodes@v1.9#humen", "onto://logistics/sc/region@v1.9#south-china"]
最终回答：本体已确认：证据：onto://logistics/sc/transfer-nodes@v1.9#humen；onto://logistics/sc/region@v1.9#south-china
```

账本落在 `runtime/agentscope/.cep-runtime/manifests/YYYY-MM-DD/<manifest_id>.jsonl`
（不进版本库，也不碰仓库根的 `var/` 与公共运行时目录）。

## 三、目录结构

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `runtime_agentscope/__init__.py` | 82 | 门面：本包对外的唯一入口，也标出向 cep-sdk-py 与 AgentScope 各要了什么 |
| `runtime_agentscope/paths.py` | 78 | 从自身位置推导代码根、隔离 home、node 可执行文件 |
| `runtime_agentscope/mount.py` | 123 | 取 Profile → 编译接入计划 → 读 Skill 正文 → 拼 systemPrompt |
| `runtime_agentscope/mcp_mount.py` | 234 | mcpServers → `StdioMCPConfig` / `HttpMCPConfig`；白名单 → `enable_tools` 与权限规则；工具名拆分；闸门改调 SDK 判定 |
| `runtime_agentscope/arguments.py` | 116 | 默认参数合并（视图由 SDK 提供）、按 schema 过滤、必填项下放、`on_tool_call` 中间件 |
| `runtime_agentscope/results.py` | 76 | 遍历消息里的 `tool_result` 块、提取 `source_uri` 证据；取文本由 SDK 提供 |
| `runtime_agentscope/ledger.py` | 110 | 账本记录（含唯一一处 Profile 读取）与落盘 |
| `runtime_agentscope/runtime.py` | 221 | 编排：mount / agent / invoke / record / selfcheck / close |
| `runtime_agentscope/errors.py` | 37 | 两个宿主侧错误类型（带 `code` 与 `allow_continue`） |
| `runtime_agentscope/scripted_model.py` | 85 | **测试替身**：不是 LLM 的 `ChatModelBase` 实现，驱动完整一轮对话 |
| `scripts/demo.py` | 228 | 11 步演示，每步都是断言 |
| `tests/*.py` | 1202 | 71 条 pytest |

## 四、适配器到底多少行，和另两个宿主比如何

同一套口径（`wc -l` 全量 / 去注释与文档后的行数）：

| 适配器 | 全量 | 非注释 | 说明 |
| --- | --- | --- | --- |
| `runtime/`（DSH） | 3433 | 2221 | 含场景解析、CEP 客户端、能力层等宿主内建件 |
| `runtime/claude/` | 1526 | 1006 | 含 219 行本地 Profile 客户端（SDK 已取代它） |
| **`runtime/agentscope/`** | **1077** | **557** | 不含测试替身（85 行）；测试 1202 行单列 |

**结论**：第三个宿主比第二个少 29% 全量行、少 45% 代码行，而它做的事情更多（权限规则映射、
入参改写、消息结构遍历、证据提取）。这就是「中间表示 + 两份实现」的收益第一次可测量：
第三个宿主不用再理解 Profile 的形状。

但它**没有**落在 `sdk/spec/API.md` §5 的「100~200 行」目标里，仍然超了 2.7 倍。多出来的
部分有明确归属，不是适配器写法松散：

| 多出来的能力 | 行数 | 为什么另外两个宿主没有 |
| --- | --- | --- |
| 白名单 → 权限规则 + `enable_tools` + 闸门 | ~50 | Claude SDK 的 `allowedTools` / `canUseTool` 现成；AgentScope 要自己建 `PermissionContext` 与规则（判定本身已由 SDK 的 `isToolAllowed` 承担） |
| 消息结构遍历与证据提取 | ~35 | Claude 的 `tool_result` 直接给文本；AgentScope 的块列表要先按 `type` 遍历、再取 `output`（取文本已由 SDK 的 `extractToolResultText` 承担，本包只剩消息结构与 `source_uri`） |
| 必填项下放 + `on_tool_call` 中间件 | ~40 | AgentScope 在调用**前**按 schema 校验，校验失败连中间件都进不去（实测），必须先把「已由场景固定」的必填项从 schema 摘掉 |
| Agent / AgentState / 模型装配 | ~30 | AgentScope 没有「只接工具」的运行时形态，必须自己造 agent |
| 中文注释与错误信息 | 520 | 三个宿主同一标准，占比 48%（Claude 34%、DSH 35%） |

**本轮已经把三块宿主无关的逻辑下沉到 SDK**：白名单闸门的判定（`isToolAllowed`）、默认参数
视图（`toolArgumentView`）、工具结果取文本（`extractToolResultText`）。落点是 sdk/cep-sdk-py 的
`adapter_helpers.py` 与 sdk/cep-sdk-ts 的 `adapter-helpers.js`，两侧同一批契约用例（`shared-helpers.json`）
加同一批差分语料。

行的变化很有限：全量 1120 → 1077（-43），非注释 592 → 557（-35）。这是本轮最重要的量化结论：
**重复写三遍的不是「行数大头」，而是「踩坑大头」**。省下的 35 行代码换来的是「第四个宿主不用
再写第四遍、也不会再踩一次 content 数组」；真正占行数的是 AgentScope 自己的装配与配置翻译，
那部分不是策略重复，砍掉就不是「下沉」而是「删功能」了。

## 五、Profile 字段名自查

```bash
grep -oE '\b(stable_sections|channel_config|spec_hash|profile_name|intent_rules|schema_version|root_hint)\b' \
  runtime/agentscope/runtime_agentscope/*.py | wc -l
# 0
```

- 结构字段（`stable_sections`、`channel_config`、`spec_hash`、`profile_name`、`intent_rules`、
  `schema_version`、根口令 `root_hint`）：**0 次**，注释与文档里也不出现。
- 唯一一处直接读 Profile：`ledger.py` 的 `profile.get('tools')`，**1 次**，理由见第七节。
- 池中之物：`merged_providers` 是账本字段（`decisions.mount`），不是 Profile 字段，
  用词边界 grep 不会误判。

这条不是靠人记着的：`tests/test_no_profile_fields.py` 把它变成了 CI 断言，另外还锁住了
「不许写死 `/Users/...`」与「代码文件不许出现反引号」两条仓库规矩。

## 六、与另两个宿主的实质差异

| 维度 | DSH（`runtime/`） | Claude（`runtime/claude/`） | AgentScope（本包） |
| --- | --- | --- | --- |
| systemPrompt | 分段注册 `section()` | 单个整段字符串 | 单个整段字符串（`Agent.system_prompt`） |
| MCP 挂载 | `ctx.tools.register` | `options.mcpServers` | `MCPClient` + `StdioMCPConfig` / `HttpMCPConfig` |
| 工具注册 | 内核 | SDK 自己挂 | `Toolkit.add_tool(MCPTool)`（**协程**，忘了 await 就是静默 0 个工具） |
| 工具命名 | `mcp__server__tool` | 同 | 同，**实测逐字一致**，白名单零翻译 |
| 白名单落点 | 四层（tools 置空 / deniedTools / allowedTools / canUseTool） | 四层（同上，宿主形态不同） | 三层（`enable_tools` / `PermissionContext.allow_rules` / 显式闸门） |
| 默认拒绝 | 是 | 是 | 是：`PermissionMode.DONT_ASK` + 只给白名单放行 |
| 入参改写点 | `selectArguments` | `canUseTool`（拿到的入参是副本，改不动调用） | `ToolMiddlewareBase.on_tool_call`（可以改，但**校验发生在它之前**） |
| 结果形态 | 普通对象 | `tool_result` | `ToolChunk.content` 块列表；`tool_result.output` 块列表（嵌套更深一层）；取文本由 SDK 统一 |
| 成败判据 | 返回体 | 返回体 | **不能看 `state`**：最终 chunk 的 `state` 仍是 `running`，块里才是 `success` |
| Skill 正文 | 注入稳定段 | 注入整段 | 注入整段（AgentScope 另有原生 skill 机制，未采用：用了第三个宿主行为就与另两个不同） |
| LLM | 内核自带 | SDK 内置 | **必须由调用方注入**，无凭据即无对话 |

四条「中间表示真的中立」的证据：

1. 工具命名约定逐字相同，`allowedTools` 直接就是 AgentScope 的白名单（8 行接线）；
2. 接入点聚合、服务名清洗、路径锚定、环境最小集全部在 SDK 里完成，适配器只搬运字段；
3. 系统提示词一行不改，`plan.systemPrompt` 原样交给 `Agent.system_prompt`；
4. 判据同源：120 条契约用例里的 `specHash`、`allowedTools`、`toolArguments`、`systemPrompt` 在
   三个宿主里都来自同一份 `build_mount_plan`。

## 七、中间表示没有覆盖的地方（本轮最重要的产出）

1. **账本要每个工具的 constraints 与 authz，`MountPlan` 没带。**
   审计要回答「这轮用的是哪份口径」，而 `tools_supplied` 需要 `constraints`（含 measures、
   require_source_uri）与 `authz`（scope、readonly）。`MountPlan` 只有工具名与默认参数，
   于是每个宿主都得回头读 Profile。`runtime/claude/src/runtime.js` 同样直接读 `profile.tools`，
   说明这是**共性缺口**而不是本宿主偷懒。
   建议：`MountPlan` 增 `toolBindings: {toolName: {constraints, authz}}`，删除适配器里那 1 处读取。

2. **入参改写没有共同落点，宿主差异会变成行为差异。**（默认参数视图已由 SDK 承担）
   DSH 在 `selectArguments`、Claude 在 `canUseTool`、AgentScope 在 `on_tool_call`，三者时机
   不同。AgentScope 尤其严格：Agent 在调用前按 `inputSchema` 校验，缺必填项时直接产出
   `state=error` 的 `tool_result`，中间件根本不执行。本包因此多了一步「把已由场景固定的
   必填项从 `required` 里摘掉」，而这一步在另两个宿主里不需要——同一份 Profile 在三个宿主上
   的**必填项集合**因此不同。
   建议：SDK 提供 `effectiveInputSchema(schema, defaults)` 并写进契约用例，让三个宿主用同一
   个判据；同时把 `on_tool_call` 式的入参改写抽成 `applyCallArguments(tool, args, plan, task)`。

3. **结果形态取文本（本轮已修）与证据地址提取（尚未）。**
   取文本已下沉为 SDK 的 `extractToolResultText`：三种宿主形态（DSH 的 `{text}`、Claude 的
   `content` 块数组、AgentScope 的 `ToolChunk.content` 与 `tool_result.output`）由同一份实现
   处理，`results.py` 从 110 行降到 76 行，只剩消息结构遍历与证据提取。仍未统一的只剩证据地址
   的提取规则（`scheme://` 最小判据），目前 Claude 侧还有一份等价实现——建议下一轮下沉为
   `extractSourceUris`。

4. **`MountPlan` 没有「Provider 合并痕迹」，账本的 `merged_providers` 只能如实落空。**
   `runtime/claude` 的账本里有 `mergedProviders`，SDK 的接入计划按接入端点聚合，不再保留
   Provider 合并关系。本包的 `decisions.mount.merged_providers` 恒为空数组——如实落空，
   而不是编造一个看起来完整的值。若账本确实需要这一项，应进 `MountPlan`。

## 八、为什么没跑真实 LLM

手上没有任何模型凭据，而本轮要证的是链路不是模型能力：

- Profile 取到了、接入计划算对了、MCP 连上了、工具被真正调用、结果里的 `source_uri` 真回到
  下一轮上下文——这些与「用哪个模型」无关；
- 若只验证「工具注册成功」，就漏掉了三件事：Agent 真的发出 `tool_call`、工具结果真的进入
  上下文、证据真的能被读到。因此演示用一个 85 行的 `ScriptedChatModel`（`ChatModelBase` 子类）
  把整轮跑完：第一轮发一次工具调用，第二轮把工具结果里的证据地址复述出来。

它是**测试替身，不是能力声明**：不推理、不泛化，只按剧本走。接真实模型时唯一要改的是
把 `ScriptedChatModel` 换成任一 `ChatModelBase` 实现，运行时的其余部分不动。

## 九、AgentScope 2.0.13 的坑（全部实测，文档里没有）

1. **文档站是 v1.0，接口差一整代**：`StdIOStatefulClient` / `HttpStatefulClient` 在 PyPI 的
   2.0.13 里不存在，导出只有 `MCPClient` / `StdioMCPConfig` / `HttpMCPConfig`。
2. **`Toolkit.add_tool` 与 `Toolkit.get_tool` 都是协程**。同步调用不报错，只产生
   「coroutine was never awaited」告警，结果是工具一个都没注册上。
3. **`list_tools` 给全名，`get_tool` 要裸名**：`mcp__server__tool` 与 `tool` 的不对称。
   裸名怎么从全名推出来（取最后一个双下划线之后，兼容撞名端点的四段名）已收进 SDK 的
   `isToolAllowed`，本包只调它、不再自己维护一套切分规则。
4. **`ToolChunk.content` 是块列表**：当字符串取得到 0 长度。取文本要遍历、只取 `type` 为
   `text` 的项；`tool_result` 块的文本又嵌在 `output` 里。这块已收进 SDK 的
   `extractToolResultText`——三个宿主各踩过一次，说明它不是宿主知识。
5. **`state` 不可信**：最终 chunk 的 `state` 仍是 `running`；块里的 `state` 才是 `success`。
6. **`enable_tools` 只影响 `list_tools`，拦不住 `get_tool`**：被过滤的名字仍能从完整缓存里解析。
   它不是安全边界，本包因此额外保留一道 `assert_tool_allowed`；判定本身调 SDK 的
   `isToolAllowed`，拒绝原因逐字透传——文案也是契约，宿主再拼一遍就会出现两种说法。
7. **Agent 校验在调用之前**：缺必填项直接产出 error 结果，中间件没有执行机会（见第七节第 2 条）。
8. **自建模型必须挂 `formatter`**：Agent 会读 `model.formatter.supported_input_media_types`，
   没有就 `AttributeError`。
9. **MCP 工具必须给权限规则**：不给就是「等待授权」，无人值守的运行时里等于挂起。
   本包用 `PermissionMode.DONT_ASK` + 白名单 allow 规则，把「等确认」变成「默认拒绝」。
10. **`Toolkit.add_tool` 之外的私有字段**：`MCPClient.get_tool` 不接收 `middlewares`，
    要给工具挂入参中间件只能写 `tool._middlewares`。这是本包唯一触碰私有 API 的地方，
    README 与 `runtime.py` 的注释里都标注了，公开 API 支持后应替换。
