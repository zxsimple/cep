# runtime

[English](README.md) | **中文**

CEP SDK 的宿主适配层。一个 Agent 宿主一个目录：

| 目录 | 宿主 | 语言 |
| --- | --- | --- |
| [`dsh/`](dsh/) | DeepSeek Harness（Cordis 插件 bundle） | JavaScript |
| [`claude/`](claude/) | Claude Agent SDK（`query()` 的 options） | JavaScript |
| [`agentscope/`](agentscope/) | AgentScope 2.0.13（Toolkit 与权限模型） | Python |

## 适配器是干什么的

SDK 把 `Profile` 变成 `MountPlan`：要起哪些 MCP 服务、允许哪些工具、注入什么 system prompt、预填哪些参数。这部分与宿主无关，在 [`../sdk/`](../sdk/)。

`MountPlan` 不能直接给宿主用。每个宿主有自己的工具注册方式、自己的权限模型、自己对 system prompt 的定义。适配器把计划翻译成那些 API，除此以外不做别的事。

    Profile  --SDK-->  MountPlan  --适配器-->  宿主 API 调用

三个宿主拿同一份计划，做的事确实不同：

| | DSH | Claude Agent SDK | AgentScope |
| --- | --- | --- | --- |
| MCP 服务 | `ctx.tools.register` | `options.mcpServers` | `MCPClient` |
| 工具白名单 | `restrict({ allow })` | `allowedTools` + `canUseTool` | `PermissionContext` 规则 |
| system prompt | `ctx.systemPrompt.section` 逐段 | 一整段字符串 | 一整段字符串 |
| 回合段 | `agent/pre-step` 钩子 | 拼进 prompt | 拼进 prompt |
| 参数改写 | 执行时 | `canUseTool` → `updatedInput` | 工具中间件 |

这张表就是适配器存在的理由：五个概念、三套互不兼容的接口，没有任何一种写法能同时套三个宿主。

## 规模

各宿主源码目录用 `wc -l` 实测：

| 宿主 | 源码 | 文件 | 测试 |
| --- | --- | --- | --- |
| `dsh/` | 3,241 行 | 9 | 113 |
| `claude/` | 1,822 行 | 9 | 54 |
| `agentscope/` | 1,499 行 | 11 | 84 |

AgentScope 最小，因为它是第三个写的：那时共享行为（白名单闸门、参数视图、工具结果取文本、场景解析）已经进了 SDK。剩下的是宿主接线，那部分无法共享。

## 适配器不许做什么

**不许读 `Profile` 字段。** `Profile` 里有 `stable_sections`、`channel_config`、`argument_defaults`、`intent_rules`。这些名字不该出现在适配器里。在这里读它们，意味着每个宿主都重新推导一遍同样的语义，而它们一定会漂移。每个适配器只 import 一个 SDK 入口（JS 宿主是 `src/sdk.js`，Python 是 `cep_sdk_py`），其余都从 `MountPlan` 拿。

有两处例外是被记录下来的，不是被藏起来的：DSH 的场景解析保留了唯一一处 `profile.intent_rules` 读取，因为场景解析在 SDK、但「什么时候调」是宿主作用域的；账本需要每个工具的 `constraints`/`authz`，而计划没带这两项。两条都列在 [`../sdk/spec/DECISIONS.md`](../sdk/spec/DECISIONS.md)。

**不许自己取业务数据。** 适配器把计划里写明的工具起起来，从不自己向 Provider 要数据。这正是分工的意义：查什么由 Agent 决定。

**不许持有 CEP 凭据去调工具。** `mcp` 与 `cli` 通道直连 Provider，不带 CEP 凭据。只有 `http` 调试通道经 CEP，且只因它是调试路径。

## 环境边界

不是每个目标到处都能跑：

| 目标 | 需要 | CI |
| --- | --- | --- |
| `make runtime-test` / `claude-test` / `agentscope-test` | 只要 Node / Python | 会跑 |
| `make runtime-check` / `claude-demo` | 真实 CEP 服务 | 会起一个 |
| `make runtime-smoke` | 本机安装 DSH 桌面应用 | 跳过 |
| `make claude-demo` 跑到真实模型 | Anthropic 凭据 | 不具备 |

`make runtime-smoke` 真起一个 DSH profile 并做真实 JSON-RPC 握手。它需要 Electron 应用，所以 CI 跳过，并在日志里说明跳过了什么，而不是悄悄省略。

## 各宿主文档

每个目录都有中英两份 README，写安装、怎么跑、看到什么算成功、代码结构、以及本宿主的坑：

- [`dsh/README.zh-CN.md`](dsh/README.zh-CN.md) —— DSH bundle、隔离 profile 安装、解耦验收
- [`claude/README.zh-CN.md`](claude/README.zh-CN.md) —— 凭据边界、四层权限模型、Skill 与 CLI 通道
- [`agentscope/README.zh-CN.md`](agentscope/README.zh-CN.md) —— AgentScope 2.0.13 的接口差异、脚本化模型演示

## 多轮对话（运行后继续交互）

三宿主「用户能连发消息」都成立，但「模型看得到上一轮说过的话」不是一回事。这件事分三层，
只有第一层是真正的连续对话：

| 能力 | DSH | Claude | AgentScope |
| --- | --- | --- | --- |
| 用户连发消息、每轮有响应 | 同一 `sessionId` 再发 `session/prompt` | 调用方循环调 `runTurn()` | 调用方循环 `agent.reply()` |
| 模型看得到上一轮原话 | 宿主维护会话历史 | `resume` 传回上一轮 `session_id` | `keep_history=True` 复用同一 Agent |
| 口径跨轮不丢 | 回合段每 turn 注入 | system prompt 自带口径三键 | system prompt 自带口径三键 |

第三层三个宿主本来就有（口径是场景级常量，写进 system prompt，不依赖上一轮文本）。改造前
缺的是第二层：Claude 每轮都是新会话、AgentScope 每轮新建 `AgentState`，于是「那改善建议呢」
能答对（口径在），「刚才那个 3.2 天是怎么算的」答不上（历史不在）。

改动落点都很小，且都不碰 SDK：Claude 记下 `session_id` 并以 `resume` 传回（切场景时清空），
AgentScope 加一个 `keep_history` 开关复用 Agent 与其 `AgentState.context`（切场景与 `close()`
时作废）。DSH 侧本来就是一等路径，用 `test/turn-profile-memory.test.mjs` 的 6 条用例锁着。

三个宿主各有一个对话入口（都需要先起 `make api`，并自备对应宿主/模型的凭据）：

| 命令 | 宿主 | 启动前要准备 |
| --- | --- | --- |
| `make dsh-chat` | DSH（Cordis 插件 / JSON-RPC） | 先 `make runtime-install`；DSH 的模型凭据（如 `DEEPSEEK_API_KEY`） |
| `make claude-chat` | Claude Agent SDK | `ANTHROPIC_API_KEY`（或兼容网关） |
| `make agentscope-chat` | AgentScope 2.0.13 | `AS_PYTHON` 指向含 agentscope 的 venv；`DEEPSEEK_API_KEY`／`OPENAI_API_KEY`／`ANTHROPIC_API_KEY` 之一 |

三个入口都支持多轮：下一轮能看到上一轮说过的话；`/help` 看命令、`/new` 开新会话、`/exit` 退出。
三个入口的输出格式一致：头部是 `CEP Runtime · 交互模式` 与 `宿主=...`，挂载行是
`已挂载：profile=...，工具=N 个`，回答以 `助手> ` 开头，每轮结尾是
`（第 N 轮 · 用时 Xms）`，失败行是 `本轮失败：...`。细节见各宿主 README 的「交互式对话」一节。

**三个宿主都仍然不能「模型在运行中主动问用户」**：`AskUserQuestion` 在默认拒绝清单里，DSH 的
`ask_user_question` 工具也没被这个 profile 装进来，AgentScope 的权限模式是 `DONT_ASK`。
那是另一件事，与多轮对话不是同一个开关。

## 完整验证

仓库根目录：

    make runtime-test claude-test        # 两个 JavaScript 宿主
    make AS_PYTHON=python agentscope-test # Python 宿主

或全部：

    make runtime-verify    # 装配断言 + 真内核冒烟 + 单元测试（需要 DSH 桌面应用）
    make claude-verify     # 安装 + 测试 + 演示
