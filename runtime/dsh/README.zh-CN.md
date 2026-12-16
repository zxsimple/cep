# runtime/dsh

[English](README.md) | **中文**

DSH 宿主适配器：包名 `@cep/cep-runtime`，是 `@deepseek-ai/dsh-base` 之上的一个 Cordis 插件 bundle。

它只挂一个插件 `cep-context`：挂载期拉一次 Profile，之后稳定段、工具集、回合段、场景解析与账本全部本地执行。挂载之后不再向 CEP 发任何上下文请求。

## 接哪三处

只有三个点：

| 接线点 | 宿主 API | 消费 |
| --- | --- | --- |
| system prompt | `ctx.systemPrompt.section({ name, order, text })`，一段一次调用 | `MountPlan.stableSections` 与 Skill 正文 |
| 工具集 | `ctx.tools.register(...)`，并在 `agent/created` 里 `agent.ctx.tools.restrict({ allow })` | `MountPlan.allowedTools` |
| 回合段 | `agent/pre-step` 钩子，`prepend: true` | `MountPlan` 与本轮 Profile，本地渲染 |

其余与宿主无关的部分——读 Profile、翻译通道、合并参数、生成白名单、写账本、场景解析——都来自 `../sdk/cep-sdk-ts/`，且只经一个入口 `src/sdk.js`。

## 怎么装、怎么跑

本 Runtime 有自己的隔离 DSH home（仓库根下 `.cep-runtime/`）和自己的 profile（`cep-runtime`），不读也不写你真实的 `~/.dsh`。

```bash
# 1. 安装：建隔离 profile、pnpm install、写 run.sh、跑一次装配断言
make runtime-install

# 2. 跑测试（113 条，node:test）
make runtime-test

# 3. 打印装配树
make runtime-dump

# 4. 交互式对话（多轮；/exit 退出）
make dsh-chat
```

`make runtime-install` 结尾会跑一次 `--dump-config` 断言，所以 patch 有问题会在安装时就失败，而不是等到第一次对话。

### 交互式对话（`make dsh-chat`）

它把 DSH Runtime 当 JSON-RPC 服务拉起来（与 `make runtime-smoke` 同一套握手），
然后逐行读用户输入、逐轮发 `session/prompt`，并把 `session.event` 里的助手文本与
工具调用打印出来。所有轮共用同一个 `sessionId`——多轮对话是 DSH 宿主原生能力，
场景记忆（零命中沿用上一次）与回合段注入都按每 turn 走。

启动前需要两件事：

1. 已运行过 `make runtime-install`（在 `.cep-runtime/` 下生成 `cep-runtime` profile）；
2. 有可用的模型凭据。DSH 默认 provider/model 是 `deepseek-official` / `deepseek-flash`，
   凭据由 DSH 的凭据服务或环境变量提供（例如 `export DEEPSEEK_API_KEY=...`）。
   可用 `DSH_PROVIDER` / `DSH_MODEL` 覆盖握手参数。

交互命令：`/help`、`/new`（换一个 `sessionId` 开新会话）、`/session`、`/exit`（`/quit`）。
退出码：`0` 正常退出；`2` 一轮都没有成功（通常是凭据缺失或无效）；`1` 握手/装配失败。

## 环境边界

两个目标需要本机安装 DSH 桌面应用，因为它们要真起内核：

| 目标 | 证明什么 | 需要 |
| --- | --- | --- |
| `make runtime-check` | 装配树里有 `cep-context` 与 `sdk-jsonrpc-server` | DSH 桌面应用 |
| `make runtime-smoke` | 内核真的接受 `initialize` 握手 | DSH 桌面应用，另加 `DSH_NODE_EXECUTABLE` 与 `DSH_INSTALL_DIR` |

`runtime-check` 只是从 dump 出来的配置里 grep 两个名字。这也正是 `runtime-smoke` 存在的理由：它真起 profile、真握手，所以「装配得上但 apply 阶段就失败」的情况能被抓住。

CI 跳过这两个目标并在日志里说明。`make runtime-test` 两个都不需要，CI 跑的是它。

## 插件 patch

`cordis.patch.yml`（72 行）是 bundle patch。在 `@deepseek-ai/dsh-base` 之上它做四件事：

- 替换 persona 与 system prompt
- 关掉生成标题的 LLM 与 HMR
- 插入 `sdk-app-startup`、`sdk-jsonrpc-server`、`cep-context`

patch 对它指向的每一行是**替换**整个 config，不是合并，所以每一行都要写全。六个字段都能被 `CEP_*` 环境变量覆盖。

## 代码结构

`src/` 共 3,241 行 / 9 个文件：

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `index.js` | 1,283 | `cep-context` 插件本体：三处接线、配置归一化、日志 |
| `cep-client.js` | 501 | CEP HTTP 客户端：拉 Profile、Provider 直读、账本批量上报 |
| `profile.js` | 491 | Profile 门面：拉取、校验、缓存、三态新鲜度 |
| `capability.js` | 278 | 直连 Provider 用的能力凭证 |
| `provider.js` | 275 | Provider 读取入口：直读，以及经 CEP 的 `http` 调试路径 |
| `ledger.js` | 178 | 本地账本：SDK 的落盘与回传接线，加 ULID |
| `scene-resolver.js` | 97 | 场景解析的宿主侧薄封装：一个「会话 → 上次场景」的 Map |
| `roots.js` | 73 | 宿主路径与环境事实：`ROOT_HINTS`、最小 env |
| `sdk.js` | 65 | SDK 入口。适配器唯一 import 的地方 |

`scripts/`：

| 脚本 | 用途 |
| --- | --- |
| `install.mjs` | 建隔离 profile、安装、写 `run.sh`、跑装配断言 |
| `run-tests.mjs` | 跑测试，带用例数守卫 |
| `smoke.mjs` | 真内核冒烟：起 profile、发 `initialize`、断言 `serverInfo.name`、发 `shutdown` |
| `chat.mjs` | 交互式多轮对话：逐行读输入，发 `session/prompt`，订阅 `session.event` |
| `verify-decoupled.mjs` | 用证据证明解耦（见下） |

## 解耦到底证明了什么

`scripts/verify-decoupled.mjs` 对着真实 CEP 服务证明两件事，并把证据打出来：

- **A.** 一轮完整对话对 CEP 的请求数为 **0**，挂载期那一次 Profile 请求除外。
- **B.** CEP 停掉之后，只要本地有缓存 Profile，运行时照样能挂载并工作。

这就是编译下发 Profile 的全部意义：运行时不依赖 CEP 在线。它是可验证的而不是被声称的，这也是那个脚本存在的理由。

## 本适配器踩过的坑

这些都是花了时间才搞清的，写下来免得再学一次：

- **`tools.restrict()` 只校验全局工具名。** 注册发生在全局，限制发生在 `agent/created` 的每个 agent 上。往那里传 `mcp__server__tool` 形态的名字等于什么都没限制，agent 会保留全部原生工具。
- **子进程 env 必须是最小集。** 传 `{ ...process.env }` 等于把宿主的凭据交给第三方 MCP 服务端。`roots.js` 只给 `PATH`、`HOME` 和计划里声明的东西。
- **只有像路径的参数才做锚定。** 把所有非绝对参数都锚定，会把 `--port` 拼成 `/repo/--port`。
- **`root_hint` 参与端点签名。** 同一段相对路径在两个不同根下是两个不同文件；把它们当成同一个端点，会把工具静默路由到错的脚本。

## 已知限制

- **有一处字段读取是被记录的，不是被删掉的。** `scene-resolver.js` 会读 `profile.intent_rules`。解析逻辑在 SDK，但「什么时候解析」是宿主作用域的，且既有的多轮断言要求规则来自 Profile。记录在 [`../../sdk/spec/DECISIONS.md`](../../sdk/spec/DECISIONS.md)。
- **没有证明真实模型对话。** 被证明的是链路：挂载、注册、调用、带 `source_uri` 的证据、账本。
- **`make runtime-verify` 需要 DSH 桌面应用**，因此跑不了 CI。三个步骤是有序的而不是并行的，因为那个顺序就是排查顺序。
