# CEP — Context Engineering Platform

[English](README.md) | **中文**

**给 Agent 供给正确上下文的平台层。** 把「上下文定义 → 场景解析 → 能力供给 → 组装 → 注入 → 留痕」固化为声明式配置加运行时服务，让 Agent 拿到正确的工具与正确的口径，并全程可追溯。

[![CI](https://github.com/zxsimple/cep/actions/workflows/ci.yml/badge.svg)](https://github.com/zxsimple/cep/actions/workflows/ci.yml)

**Keywords**: Agent Context Platform · AI Context Platform · Context Infra · Context Engineering Platform · 上下文工程 · 智能体上下文 · 上下文基础设施

---

## 为什么需要它

Agent 落地时反复撞上同一批问题：

| 问题 | 后果 |
| --- | --- |
| 口径散落在提示词里 | 同一指标在不同 Agent 里算出不同结果，无法对账 |
| 业务知识预塞进上下文 | 上下文膨胀、成本失控、模型被无关信息带偏 |
| 工具无约束地下发 | Agent 拿不确定的版本查数，结论不可复现 |
| 没有问题出处 | 审计问「这个数字按哪版口径算的」答不出来 |

CEP 的解法是把「给什么工具、带什么约束」从提示词里抽出来，变成可评审、可版本化、可回放的配置。

## 三个核心判断

**一、能力供给，不预取数据。** Engine 只下发「有哪些工具、各自带什么口径约束」，业务数据由 Agent 在需要时调工具取回，结果自带来源。预设业务知识等于替 Agent 决定了「这次该查什么」，而选工具恰恰是主模型该做的判断。

**二、口径是场景级常量，不是每轮推导的。** 同一指标的口径版本在场景里固定下来，不依赖「这一轮任务文本有没有提到指标名」。否则多轮对话的 follow-up 句子（「那改善建议呢」）就会丢掉版本，取回两套不同定义。

**三、运行时不依赖 CEP 在线。** Spec 编译成 Profile 下发，Runtime 自持执行。CEP 停掉后仍能用缓存 Profile 工作——这是解耦的实质收益，也是可验证的。

## 快速开始

```bash
git clone https://github.com/zxsimple/cep.git
cd cep

# 服务端依赖
cd service && python3 -m venv .venv && ./.venv/bin/pip install -e ".[dev]" && cd ..

# 起服务
make api        # http://127.0.0.1:8010

# 另开一个终端，跑完整链路演示
make cepctl CEPCTL_ARGS="demo"
```

跑通后你会看到：场景被确定性命中（`resolved_by=intent_rules`）、三个只读工具带口径约束下发、轮次段只含 `task_context`、每次组装落一条可回放的 Manifest。

## 想自己接一个 Agent

两条路，同一份契约。按你要做的事选一条。

**路一：用 SDK 接一个新宿主。** 挂载是三行伪代码，`translate` 上面已经写好了：

```text
profile = fetchProfile({ cepBaseUrl, scene, principal, scopes, cacheDir })
plan    = buildMountPlan(profile, { pathRoots, nodeExecutable, providerEnv, hostSupportsCli })
host    = translate(plan)   // mcpServers → 宿主的 MCP 配置；allowedTools → 宿主的白名单；
                            // systemPrompt → 宿主的提示词位；toolArguments → 调用期合并
```

七步，一步对应一个 SDK 函数，见 [sdk/ADAPTER_GUIDE.zh-CN.md](sdk/ADAPTER_GUIDE.zh-CN.md)。本仓库的三个宿主就是三份能跑的 `translate` 实现，非注释行分别是 557 到 2218 行；接第四个宿主按第三个推出约 450 到 600 行。

**路二：先把链路看懂。** [DEVELOPER_GUIDE.zh-CN.md](DEVELOPER_GUIDE.zh-CN.md) 用八步把这件活手工走一遍——拉 Profile → 拼 systemPrompt → 翻译 `channel` → 下白名单 → 合并参数 → 跑一轮 → 写账本 → 自检。上面没有一步被藏起来，读一遍的价值就在这里。

想直接要一个能跑的骨架而不是一份指南，`examples/minimal-agent/` 就是路二的五步版本：

```bash
cd examples/minimal-agent && node agent.mjs
```

零依赖单文件：拉 Profile → 组 systemPrompt → 起 MCP 子进程 → 调工具拿带 `source_uri` 的证据 → 写本地账本。它**不接 LLM**——证明的是链路通了，不是模型答得好。

架构与模块职责见 [ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md)。

## 验收

```bash
make validate        # 配置校验        14 通过 0 失败
make test            # 服务端          268 passed
make eval            # 基线评测门禁     3 通过，门禁通过
make openapi-check   # 契约漂移检查     契约一致
make cli-test        # CLI 通道        13 通过
make mcp-test        # MCP 通道        16 通过
make client-verify   # TS 客户端       31 通过（含 tsc 与漂移检查）
make runtime-test    # DSH Runtime     113 通过
make claude-test     # Claude Runtime   54 通过
make agentscope-test # AgentScope 宿主  84 通过
make sdk-verify      # SDK（TypeScript） 160 条契约用例 + 65 条 IO 测试
make sdk-py-verify   # SDK（Python）     160 条契约用例 + 102 条 pytest + 差分
make sdk-diff        # 跨语言差分        42 + 240 + 5 + 468 组输入，逐字节相同
```

`make runtime-check`（装配断言）与 `make runtime-smoke`（真内核握手）需要本机安装 DSH 桌面应用，CI 中跳过。`make sdk-diff` 是「两个 SDK 实现等价」唯一的硬证据——两侧都跑通同一批 160 条用例不算数。

## 交互式对话

三个宿主各有一个多轮对话入口（先起 `make api`，并自备对应宿主的模型凭据）：

| 命令 | 宿主 | 启动前要准备 |
| --- | --- | --- |
| `make dsh-chat` | DSH（Cordis 插件 / JSON-RPC） | 先 `make runtime-install`；DSH 的模型凭据（如 `DEEPSEEK_API_KEY`） |
| `make claude-chat` | Claude Agent SDK | `ANTHROPIC_API_KEY`（或兼容网关） |
| `make agentscope-chat` | AgentScope 2.0.13 | `AS_PYTHON` 指向含 agentscope 的 venv；`DEEPSEEK_API_KEY`／`OPENAI_API_KEY`／`ANTHROPIC_API_KEY` 之一 |

每个入口都逐行读输入，下一轮看得到上一轮说过的话：`/help` 看命令、`/new` 开新会话、`/exit` 退出。细节见 `runtime/` 下各宿主 README 的「交互式对话」一节。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 服务端 | Python 3.12 · FastAPI 0.165 · pydantic 2.14 |
| 客户端 | TypeScript 5.9（零运行时依赖，类型由 OpenAPI 生成） |
| SDK | **一份契约、两个实现**：TypeScript（零运行时依赖、无构建步骤）与 Python（只依赖 `pyyaml`），由 120 条可执行用例加跨语言差分测试钉住 |
| 运行时 | DSH 0.2.3-alpha.2 · Claude Agent SDK 0.3.337 · AgentScope 2.0.13 |
| 通道 | cepctl CLI · MCP 服务端（零依赖） · DSH Skill |
| 存储 | **零数据库、零中间件**：配置即代码（YAML/JSON），账本是追加式 JSONL |

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| [service/](service/) | Python 服务端：Spec 校验、场景解析、语义路由、上下文组装、Provider、Manifest 账本、Profile 编译器、HTTP API |
| [client/](client/) | TypeScript 客户端，契约由 OpenAPI 生成 |
| [sdk/](sdk/) | 契约与它的指南：`spec/` 放语言无关的 schema、160 条用例、7 条裁决与 API 文档；`README.md` 与 `ADAPTER_GUIDE.md` 是消费它们的方式 |
| [sdk/cep-sdk-ts/](sdk/cep-sdk-ts/) | TypeScript 实现：纯 ESM，零运行时依赖，无构建步骤 |
| [sdk/cep-sdk-py/](sdk/cep-sdk-py/) | 同一份契约的 Python 实现，只依赖 `pyyaml` |
| [runtime/](runtime/) | 宿主适配层：把 Profile 翻译成某个 Agent 宿主能直接用的形状 |
| [runtime/dsh/](runtime/dsh/) | DSH 宿主：用宿主的插件 API 注册稳定段、工具与回合段 |
| [runtime/claude/](runtime/claude/) | Claude Agent SDK 宿主：把接入计划映射成 `options.mcpServers` 与工具白名单 |
| [runtime/agentscope/](runtime/agentscope/) | AgentScope 宿主的第三个 Runtime，经 Python SDK 消费同一份 Profile |
| [cli/](cli/) | `cepctl`：六个子命令 + 一键演示 |
| [mcp-server/](mcp-server/) | MCP 服务端：JSON-RPC over stdio，把能力暴露成三个只读工具 |
| [skills/](skills/) | DSH Skill：时效分析技能 |
| [config/](config/) | 配置即代码：Spec、Provider、工具目录、度量目录、意图规则、评测集 |
| [examples/](examples/) | 可运行骨架 |
| [DEVELOPER_GUIDE.zh-CN.md](DEVELOPER_GUIDE.zh-CN.md) | 基于 CEP 实现 Agent 的逐步指南 |
| [ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md) | 架构与模块职责的详细说明 |

## 边界

这个仓库是**证明概念成立**的 MVP，不是生产可用的平台。三条边界必须说清：

- **Provider 未接真实系统**：三个平台类 Provider 读的是 `config/fixtures/` 下的脱敏快照。链路的形状对，数据的真实性未证。
- **身份是请求头自述**：`X-CEP-Principal` 由调用方自己填，没有做主体认证。账本里的 `principal_ref` 可被伪造。
- **跨宿主语义一致性无证据**：三个 Runtime 证明的是「同一份 Profile 能被三个完全不同的宿主消费」，不证明「三个宿主给出同样的回答」。已经证到的比这窄但更硬：两个 SDK 实现在同一输入上算出逐字节相同的结果。

它证明的是链路与契约成立。要进生产，还差真实 Provider 接入、真实 IAM、规模与性能验证。

## 许可

MIT，详见 [LICENSE](LICENSE)。
