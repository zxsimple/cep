# CEP AgentScope Runtime（runtime/agentscope）

[English](README.md) | **中文**

基于 **AgentScope 2.0.13** 的 CEP 宿主适配器。它把 CEP 下发的接入计划（`MountPlan`）翻成
AgentScope 的 MCP 接入、权限规则与工具集，跑完一轮再落一条账本。中间表示的契约本身在
`sdk/spec/`，本包不重复解释它为什么那样设计。

- 语言 / 依赖：Python 3.12 + `agentscope==2.0.13` + 同仓 `sdk/cep-sdk-py`（import 名 `cep_sdk_py`）
- 源码：**11 个 `.py`，全量 1499 行**；去空行、整行注释与文档字符串后 **791 行**
  （其中 `scripted_model.py` 85 行是测试替身，扣除后 1414 行 / 744 行）
- 测试：**84 条 pytest**（无 node 时 78 通过 + 6 跳过）；演示脚本 11 步
- Profile 结构字段名出现次数：**0**
- 直接读到的 Profile 字段：**1 处**（账本要每个工具的 `constraints` 与 `authz`，见第七节）

**多轮对话：** `create_agent(..., keep_history=True)` 复用上一次的 Agent 与其
`AgentState.context`，第二轮的 `reply()` 因此看得到第一轮说过的话。默认 `False`
保持「一次装配一次对话」的旧语义——批处理式一轮一答不该背上上一轮的历史。
切场景（`attach_context`）与 `close()` 都会让缓存作废，所以跨场景不可能复用旧 Agent；
复用时会把入参中间件的 `{task}` 换成本轮文本，否则默认参数里填的还是上一轮的问题。
锁住这些的是 `tests/test_multiturn.py` 的 7 条用例。

---

## 一、怎么装

AgentScope 装在独立虚拟环境里（本仓库 service 的虚拟环境没有它）：

```bash
python3 -m venv /tmp/as-venv
/tmp/as-venv/bin/python -m pip install agentscope==2.0.13 pytest
```

跑通链路还有两个前置条件：node 在 PATH 上（MCP 服务端是 Node 进程），CEP 服务在跑
（Profile 从它取）：

```bash
# 终端 1：CEP 服务
cd <repo> && make api            # 监听 127.0.0.1:8010

# 终端 2：node 必须在 PATH 上
export PATH=<node 目录>:$PATH && node -v
```

本包不发布到索引，靠 `PYTHONPATH` 引用同仓的 `sdk/cep-sdk-py`。演示与测试脚本自己拼好了
路径，只有手工 import 时才需要：

```bash
export PYTHONPATH=<repo>/sdk/cep-sdk-py:<repo>/runtime/agentscope
```

## 二、怎么跑

```bash
# 1) 演示：真连 MCP、真调工具、真拿证据；不接 LLM
/tmp/as-venv/bin/python runtime/agentscope/scripts/demo.py

# 2) 测试：84 条（其中 6 条真起 Node 子进程，缺 node 或 CEP 不可达时整组跳过并说明原因）
cd runtime/agentscope && /tmp/as-venv/bin/python -m pytest
```

等价的 make 目标（`AS_PYTHON` 要指向同时装了 pytest 与 agentscope 的解释器）：

```bash
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-test   # 84 passed，守卫下限 84
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-demo
```

### 交互式对话（`make agentscope-chat`）

演示跑一轮就退出，对话用：

```bash
export DEEPSEEK_API_KEY=...        # 或 OPENAI_API_KEY / ANTHROPIC_API_KEY
make AS_PYTHON=/tmp/as-venv/bin/python agentscope-chat
```

它挂载一次 Profile，逐行读输入；每轮调用 `create_agent(keep_history=True)` 复用同一个
Agent，因此第二轮看得到第一轮说过的话。默认 provider 按环境变量推断（`DEEPSEEK_API_KEY`
优先），可用 `AGENTSCOPE_PROVIDER` / `AGENTSCOPE_MODEL` / `AGENTSCOPE_API_KEY` /
`AGENTSCOPE_BASE_URL` 显式指定。交互命令：`/help`、`/new`（丢历史开新会话）、
`/session`、`/exit`（`/quit`）。

没有模型凭据时可用测试替身核对对话循环（不接 LLM，仅验证接线）：

```bash
cd runtime/agentscope && /tmp/as-venv/bin/python scripts/chat.py --scripted
# 或经 make：make AS_PYTHON=/tmp/as-venv/bin/python agentscope-chat CHAT_ARGS=--scripted
```

### 看到什么算成功

演示共 11 步，每步都是断言：

- 退出码 `0`：全部通过，最后一行是
  `演示结论：Profile 经中间表示挂进 AgentScope，工具真实被调用，证据带 source_uri 回到对话。`
- 退出码 `2`：环境不足（缺 agentscope、PATH 上没有 node、CEP 不可达且本地无缓存），
  会打印人话原因而不是堆栈。
- 其他非零码：某一步断言失败。

CEP 不可达但本地有该场景的 Profile 缓存时按离线回落继续跑，`Profile 来源` 显示
`offline_cache`；CEP 可达时是 `network`（首次取）或 `revalidated`（带 ETag 复验）。

测试成功就是 `84 passed`。把 node 从 PATH 拿掉再跑同一个命令，得到 `78 passed, 6 skipped`
——跳过的正是那 6 条要起 Node 子进程的用例，不是静默通过。

以下为 2026-12-14 实跑输出（截取，绝对路径已省略）：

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

账本落在隔离 home 下的 `manifests/YYYY-MM-DD/<manifest_id>.jsonl`。隔离 home 的缺省值是
`<repo>/.cep-runtime/agentscope-runtime`（可用 `CEP_AGENTSCOPE_HOME` 覆盖），演示脚本显式
指定为 `runtime/agentscope/.cep-runtime`。两者都不进版本库，也不碰仓库根的 `var/`。

## 三、目录结构与模块职责

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `runtime_agentscope/__init__.py` | 86 | 门面：对外唯一入口，同时标出向 cep-sdk-py 与 AgentScope 各要了什么 |
| `runtime_agentscope/paths.py` | 79 | 从自身位置推导代码根、隔离 home、node 可执行文件与根口令映射 |
| `runtime_agentscope/mount.py` | 123 | 取 Profile → 编译接入计划 → 读 Skill 正文 → 拼 systemPrompt |
| `runtime_agentscope/mcp_mount.py` | 234 | mcpServers → `StdioMCPConfig` / `HttpMCPConfig`；白名单 → `enable_tools` 与权限规则；工具名拆分；闸门 |
| `runtime_agentscope/arguments.py` | 129 | 默认参数合并、按 schema 过滤、必填项下放、`on_tool_call` 中间件 |
| `runtime_agentscope/results.py` | 76 | 遍历消息里的 `tool_result` 块，提取 `source_uri` 证据 |
| `runtime_agentscope/ledger.py` | 110 | 账本记录（含唯一一处 Profile 读取）与落盘 |
| `runtime_agentscope/scene_tracker.py` | 102 | 会话侧场景记忆：命中即采用、零命中沿用上一次，并留下告警 |
| `runtime_agentscope/runtime.py` | 438 | 编排：mount / scene / agent / invoke / record / selfcheck / close |
| `runtime_agentscope/errors.py` | 37 | 两个宿主侧错误类型（带 `code` 与 `allow_continue`） |
| `runtime_agentscope/scripted_model.py` | 85 | **测试替身**：不是 LLM 的 `ChatModelBase` 实现，按剧本驱动一轮对话 |
| `scripts/demo.py` | 229 | 11 步演示，每步都是断言 |
| `scripts/chat.py` | 267 | 交互式多轮对话：逐行读输入，`keep_history=True` 复用 Agent |
| `tests/*.py` | 1679 | 84 条 pytest（含 `conftest.py` 214 行） |

源码 11 个文件合计 1499 行；测试与演示不在这个口径内，单列。

## 四、行数：与另两个宿主同口径对比

一把尺子量三个，两列口径都写清楚：

- **全量**：`wc -l`，包含注释、文档与空行。
- **代码行**：去掉空行、整行注释（Python 的 `#`、JS 的 `//` 与 `/* … */` 整块）以及文档块
  （Python 文档字符串、JS 的 JSDoc 续行）。三棵树由同一个脚本量出，四类相加都能对回全量。

| 适配器 | 文件 | 全量 | 代码行 |
| --- | --- | --- | --- |
| `runtime/dsh/src` | 9 个 `.js` | 3241 | 2077 |
| `runtime/claude/src` | 9 个 `.js` | 1822 | 1152 |
| **`runtime/agentscope/runtime_agentscope`** | **11 个 `.py`** | **1499** | **791** |

第三个宿主比 Claude 宿主少 18% 全量行、少 32% 代码行；比 DSH 宿主少 55% 全量行、少 63%
代码行。扣掉 85 行测试替身后是 1414 行 / 744 行，结论不变。

按模块同口径对照（只列两边职责对齐的）：

| 职责 | AgentScope | Claude |
| --- | --- | --- |
| MCP 接线与权限 | `mcp_mount.py` 234 | `mcp-mount.js` 412 |
| 运行时编排 | `runtime.py` 438 | `runtime.js` 699 |
| 账本 | `ledger.py` 110 | `manifest-ledger.js` 127 |
| 路径推导 | `paths.py` 79 | `paths.js` 80 |
| 场景记忆 | `scene_tracker.py` 102 | `scene-tracker.js` 87 |
| 入口 | `__init__.py` 86 | `index.js` 87 |

注释与文档的占比三个宿主相近（31% / 32% / 29%），不是本宿主行数差异的原因；差在运行时就
要自己造的装配层（见下一节）。

## 五、Profile 字段名自查

适配器不应该认识 Profile 的段结构。这条用 grep 钉住：

```bash
grep -oE '\b(stable_sections|channel_config|spec_hash|profile_name|intent_rules|schema_version|root_hint)\b' \
  runtime/agentscope/runtime_agentscope/*.py | wc -l
# 0
```

- 结构字段（`stable_sections`、`channel_config`、`spec_hash`、`profile_name`、`intent_rules`、
  `schema_version`、根口令 `root_hint`）：源码目录 **0 次**，注释与文档里也不出现。
- 全包范围（含 `tests/`）同一 grep 有 45 次命中，**全部在测试里**：`conftest.py` 造 Profile
  夹具、`test_no_profile_fields.py` 的守卫断言本身、`test_mount.py` 与 `test_scene.py` 的
  输入数据。源码目录仍然是 0。
- 唯一一处直接读 Profile 的键：`ledger.py` 的 `profile.get('tools')`，**1 次**，理由见第七节。
- 池中之物：`merged_providers` 是账本字段（`decisions.mount`），不是 Profile 字段，用词边界
  grep 不会误判。

这条不是靠人记着：`tests/test_no_profile_fields.py` 把它变成了断言，同时锁住「不许写死
`/Users/...`」「代码文件不许出现反引号」「适配器助手不许在本地再实现一遍」三条仓库规矩。

## 六、与另两个宿主的实质差异

| 维度 | DSH（`runtime/dsh`） | Claude（`runtime/claude`） | AgentScope（本包） |
| --- | --- | --- | --- |
| systemPrompt | 分段注册 `section()` | 单个整段字符串 | 单个整段字符串（`Agent.system_prompt`） |
| MCP 挂载 | `ctx.tools.register` | `options.mcpServers` | `MCPClient` + `StdioMCPConfig` / `HttpMCPConfig` |
| 工具注册 | 内核 | SDK 自己挂 | `Toolkit.add_tool(MCPTool)`（**协程**，忘了 await 就是静默 0 个工具） |
| 工具命名 | `mcp__server__tool` | 同 | 同，**实测逐字一致**，白名单零翻译 |
| 白名单落点 | 四层 | 四层（宿主形态不同） | 三层（`enable_tools` / `PermissionContext.allow_rules` / 显式闸门） |
| 默认拒绝 | 是 | 是 | 是：`PermissionMode.DONT_ASK` + 只给白名单放行 |
| 入参改写点 | `selectArguments` | `canUseTool`（入参是副本，改不动调用） | `ToolMiddlewareBase.on_tool_call`（能改，但**校验发生在它之前**） |
| 结果形态 | 普通对象 | `tool_result` | `ToolChunk.content` 块列表；`tool_result.output` 块列表（嵌套更深一层） |
| 成败判据 | 返回体 | 返回体 | **不能看 `state`**：最终 chunk 的 `is_last` 为真时 `state` 仍是 `running`，块里才是 `success` |
| Skill 正文 | 注入稳定段 | 注入整段 | 注入整段（AgentScope 另有原生 skill 机制，未采用：用了第三个宿主的行为就与另两个不同） |
| LLM | 内核自带 | SDK 内置 | **必须由调用方注入**，无凭据即无对话 |
| 场景记忆 | 宿主内建 | `scene-tracker.js` | `scene_tracker.py`（判定在 SDK，记账在本包） |

工具名这一条是中间表示中立性的硬证据：`allowed_tools_by_server()` 把白名单按服务名归集
只有 8 行，一个字符都不用翻译。接入点聚合、服务名清洗、路径锚定、环境最小集同样在 SDK 里
完成，适配器只搬运字段。

## 七、中间表示没有覆盖的地方

1. **账本要每个工具的 `constraints` 与 `authz`，`MountPlan` 没带。**
   审计要回答「这轮用的是哪份口径」，而 `tools_supplied` 需要 `constraints`（含 measures、
   require_source_uri）与 `authz`（scope、readonly）。`MountPlan` 只有工具名与默认参数，
   于是每个宿主都得回头读 Profile。`runtime/claude/src/runtime.js` 同样直接读
   `profile.tools`，说明这是共性缺口而不是本宿主偷懒。本包的 `ledger.py` 因此留着那 1 处读取。

2. **入参改写没有共同落点，宿主差异会变成行为差异。**
   DSH 在 `selectArguments`、Claude 在 `canUseTool`、本包在 `on_tool_call`，三者时机不同。
   AgentScope 最严格：Agent 在调用前按 `inputSchema` 校验，缺必填项时直接产出 error 的
   `tool_result`，中间件根本不执行。本包因此多一步「把已由场景固定的必填项从 `required`
   里摘掉」（`effective_input_schema`）——同一份 Profile 在三个宿主上的必填项集合因此不同。

3. **证据地址的提取规则还没统一。**
   取文本已经统一（`extract_tool_result_text`），本包 `results.py` 只剩消息结构遍历与
   `scheme://` 最小判据；Claude 侧还有一份等价实现。

4. **`MountPlan` 没有 Provider 合并痕迹。**
   Claude 宿主的账本里有 `mergedProviders`，接入计划按端点聚合后不再保留合并关系。本包的
   `decisions.mount.merged_providers` 恒为空数组——如实落空，而不是编造一个看起来完整的值。

## 八、为什么没跑真实 LLM

手上没有任何模型凭据，而本轮要证的是链路不是模型能力：

- Profile 取到了、接入计划算对了、MCP 连上了、工具被真正调用、结果里的 `source_uri` 真回到
  下一轮上下文——这些与「用哪个模型」无关；
- 若只验证「工具注册成功」，就漏掉了三件事：Agent 真的发出 `tool_call`、工具结果真的进入
  上下文、证据真的能被读到。因此演示用一个 85 行的 `ScriptedChatModel`（`ChatModelBase`
  子类）把整轮跑完：第一轮发一次工具调用，第二轮把工具结果里的证据地址复述出来。

它是**测试替身，不是能力声明**：不推理、不泛化，只按剧本走。接真实模型时唯一要改的是把
`ScriptedChatModel` 换成任一 `ChatModelBase` 实现，运行时的其余部分不动。

## 九、AgentScope 2.0.13 的坑（实测）

1. **文档站是 v1.0，接口差一整代**：`StdIOStatefulClient` / `HttpStatefulClient` 在 PyPI 的
   2.0.13 里不存在，`agentscope.mcp` 只导出 `MCPClient` / `StdioMCPConfig` / `HttpMCPConfig`。
2. **`Toolkit.add_tool` 与 `Toolkit.get_tool` 都是协程**。同步调用不报错，只产生
   「coroutine was never awaited」告警，结果是工具一个都没注册上。
3. **`list_tools` 给全名，`get_tool` 要裸名**：`mcp__server__tool` 与 `tool` 的不对称。
   从后往前找最后一个双下划线才能兼容撞名端点的四段名（`mcp__a_b__cafa3589__tool_b`）；
   切分规则收在 SDK 的 `isToolAllowed`，本包只调它。
4. **`ToolChunk.content` 是块列表**（`List[TextBlock | DataBlock]`）：当字符串取得到 0 长度。
   取文本要遍历、只取 `type` 为 `text` 的项；`tool_result` 块的文本又嵌在 `output` 里。
   这块已收进 SDK 的 `extractToolResultText`。
5. **`state` 不可信**：最终 chunk 的 `is_last` 为真时 `state` 仍是 `running`，块里的 `state`
   才是 `success`。
6. **`enable_tools` 只影响 `list_tools`，拦不住 `get_tool`**：被过滤的名字仍能从完整缓存里解析。
   它不是安全边界，本包因此额外保留一道 `assert_tool_allowed`；判定本身调 SDK 的
   `isToolAllowed`，拒绝原因逐字透传——文案也是契约，宿主再拼一遍就会出现两种说法。
7. **Agent 校验在调用之前**：缺必填项直接产出 error 结果，中间件没有执行机会（见第七节第 2 条）。
8. **自建模型必须挂 `formatter`**：Agent 在 prepend 阶段读
   `model.formatter.supported_input_media_types`，没有就 `AttributeError`。
9. **MCP 工具必须给权限规则**：不给就是「等待授权」，无人值守的运行时里等于挂起。
   本包用 `PermissionMode.DONT_ASK` + 白名单 allow 规则，把「等确认」变成「默认拒绝」。
10. **`Toolkit.add_tool` 之外的私有字段**：`MCPClient.get_tool` 不接收 `middlewares`，要给工具
    挂入参中间件只能写 `tool._middlewares`。这是本包唯一触碰私有 API 的地方，`runtime.py` 的
    `attach_middleware` 与注释里都标注了，公开 API 支持后应替换。
