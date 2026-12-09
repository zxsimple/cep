# CEP 企业统一上下文工程平台

一句话定位：把「上下文定义 → 场景解析 → 能力供给 → 组装 → 注入 → 留痕」固化为声明式配置加运行时服务，让 Agent 拿到正确的工具与正确的口径，并全程可追溯。

本仓库**只发布代码**。调研、架构方案、PRD、评审与验收等过程文档不随代码分发，需要时从内部知识库获取。

## 目录

| 目录 | 内容 |
| --- | --- |
| [cep/](cep/README.md) | 全部代码与配置：CEP 服务端（含 Profile 编译器）、TypeScript 客户端、两个 Agent Runtime（DSH 宿主与 Claude Agent SDK 宿主，同一份 Profile 契约）、cepctl CLI、MCP 服务端、DSH Skill |

## 三条上手路径

| 你想做什么 | 从这里进 |
| --- | --- |
| 看代码怎么组织、各模块职责 | [cep/README.md](cep/README.md) |
| 亲手跑一遍（CLI / MCP / Skill 三通道） | [cep/README.md](cep/README.md) 的「快速开始」 |
| 自己接一个 Agent | [cep/examples/minimal-agent/](cep/examples/minimal-agent/) —— 零依赖骨架，拉 Profile、起 MCP、调工具、落账本五步 |

## 交付状态

MVP 已完成（六周），四条成功标准全部达标。需要先说清的边界：这个 MVP 用的是**脱敏快照**（不接真实 Provider）、**请求头自述身份**（不接真实 IAM）、**单一 DSH 内核 + 单一 Claude 宿主**（未验证跨宿主语义一致性）。它证明的是链路与契约成立，不是生产可用。

## 验收

在 `cep/` 下执行：

    make validate        # 配置校验：14 通过 0 失败
    make test            # 服务端：268 个用例
    make eval            # 基线评测门禁：3 通过，门禁通过
    make cli-test        # CLI 通道：13 个用例
    make mcp-test        # MCP 通道：16 个用例
    make client-verify   # TS 客户端：31 个用例 + 契约漂移检查
    make runtime-test    # DSH 参考 Runtime：113 个用例
    make claude-test     # Claude Agent SDK Runtime：38 个用例
    make openapi-check   # 契约一致

## 技术栈

| 层 | 版本 |
| --- | --- |
| Python | 3.12 + FastAPI 0.165 + pydantic 2.14 |
| Node | 24.x（原生 TS 剥离，`node:test`） |
| DSH | 0.2.3-alpha.2 |
| Claude Agent SDK | 0.3.337 |

零数据库、零中间件：配置即代码（YAML/JSON），运行态产物是不可变账本（JSONL）。
