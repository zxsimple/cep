# CEP 架构与模块职责

[English](ARCHITECTURE.md) | **中文**

> 本文是 [README.zh-CN.md](README.zh-CN.md) 的展开：README 回答「这是什么、怎么跑」，本文回答「为什么这样设计、各模块负责什么」。真要动手接 Agent，看 [DEVELOPER_GUIDE.zh-CN.md](DEVELOPER_GUIDE.zh-CN.md)。
> 过程文档（09~18 号：MVP 计划、架构演进、PRD、周评审、验收报告）不随仓库分发，需要时从内部知识库获取。开发者指南是例外——它随代码分发，即 DEVELOPER_GUIDE.md。

一句话定位：CEP 把「上下文定义 → 场景解析 → 能力供给 → 组装 → 注入 → 留痕」这条链路固化为声明式配置加运行时服务，让 Agent 拿到正确的工具与正确的口径，并全程可追溯。

**MVP 已完成（W1 至 W6 全部交付）。** 终验收结论、四条成功标准的逐条判定、遗留清单与下一步建议见 13-六周交付评审与终验收记录：四条标准**全部达标**，但「达标」的范围限于脱敏快照、请求头自述身份、单一 Runtime 三个边界（见 §3.10）。

当前已交付（配置体系、Spec 校验、场景解析、语义路由、上下文组装、Provider 取数、Manifest 账本、HTTP API、TypeScript 客户端、CEP 参考 Agent Runtime、基线评测执行器与真内核冒烟），运行形态为零数据库、零中间件：配置即代码（YAML／JSON），运行态产物是不可变账本。

W5 新增的 `runtime/` 是一个**独立的 CEP 参考 Agent Runtime**（bundle 名 `@cep/cep-runtime`），不是装进用户 desktop profile 的插件：隔离 home 为 `.cep-runtime/`、profile 名 `cep-runtime`、既能被 DSH CLI 拉起，也能作为 SDK JSON-RPC 协议服务被业务系统程序化驱动。

## 1. 目录结构

| 目录 | 作用 | 当前状态 |
| --- | --- | --- |
| config/ | 配置体系：场景、来源、预算、渲染与策略的全套 YAML，是 CEP 的唯一事实来源（配置即代码） | W1 已交付 |
| config/tools/ | 工具目录：把 Spec 的 sources[].purpose 映射成 Agent 可调用的工具名，并给出鉴权 scope 与基线约束 | W2 已交付 |
| config/measures/ | 度量目录：权威指标口径定义、业务别名、版本与生效窗口，供路由锁定口径 | W2 已交付 |
| config/prompts/ | 提示词目录：stable 段名到具体正文与可追溯出处的映射 | W2 已交付 |
| config/fixtures/ | Provider 数据夹具：指标、本体、知识库三份脱敏快照，统一文档头 apiVersion: cep/v3 + kind: ProviderFixture | W3 已交付 |
| service/ | Python 服务端：cep.core（错误码／标识符／账本／枚举）、cep.spec（Pydantic 校验模型）、cep.catalog（三个配置目录的装载）、cep.resolver／router／builder（解析、路由、组装纯函数）、cep.pipeline（五步编排）、cep.provider（三个 Provider 实现）、cep.profile（Profile 编译与产物契约）、cep.manifest（追加式账本）、cep.api（FastAPI 路由与异常映射）、cep.eval（基线评测执行器） | W1 至 W6 已交付；Profile 下沉改造已交付 |
| service/scripts/ | 契约导出脚本：export_openapi.py 生成仓库根 openapi.json，并支持 --check 漂移检查 | W3 已交付 |
| openapi.json（仓库根） | HTTP 契约文件：10 条路径、10 个操作、32 个 schema、2 个 securityScheme、2495 行，由 make openapi 生成、随代码一起维护。其中 `POST /v1/tools/invoke` 标注 `deprecated=true` | W3 已交付，W4 补鉴权，Profile 下沉改造补 4 条新路径；第二轮 Provider 通道化未新增路径（只降级既有端点） |
| client/ | TypeScript 客户端：CepClient 六个方法、三层错误类型、由契约生成的类型，零构建依赖 | W4 已交付 |
| runtime/ | 宿主适配层。把 MountPlan 翻译成某个 Agent 宿主能直接用的形状；与宿主无关的部分都在 `sdk/` | 已交付；三个宿主见下面几行 |
| runtime/dsh/ | CEP 参考 Agent Runtime：`@cep/cep-runtime` bundle（patch over `@deepseek-ai/dsh-base`）、`cep-context` 三注入点插件、Profile 客户端与本地场景解析器、Provider 直连客户端、本地账本、隔离 profile 安装器、SDK JSON-RPC 协议服务 | W5 已交付；Profile 下沉改造后挂载期只拉一次 Profile，运行期零回源 |
| runtime/claude/ | 第二个 Agent Runtime：`@cep/cep-runtime-claude`，基于 Claude Agent SDK（实测 0.3.337）。消费**同一份** Profile 契约，把 `channel_config` 翻译成 SDK 的 `options.mcpServers`，自带 CLI 子进程，不需要单独装 `claude` CLI。刻意不 import `runtime/dsh/`：一套装不上不能把另一套带崩 | 已交付；**真实对话未跑通**（本机无 Anthropic 凭据，`make claude-demo` 停在环境边界），装配链路已验证 |
| sdk/ | 契约层：`spec/` 放语言无关的契约（MountPlan schema、10 组 120 条可执行用例、D1～D7 七条裁决、`API.md`、改造方案、拆分分析）；`README.md` 与 `ADAPTER_GUIDE.md` 是适配器消费它的方式 | 已交付；下面两个实现与三个宿主都建在它之上 |
| sdk/cep-sdk-ts/ | 契约的 TypeScript 实现：七个核心函数、三个适配器助手、MCP／CLI 通道执行器、规范化 JSON 与摘要。纯 ESM，零运行时依赖，无构建步骤 | 已交付；160 条契约用例 + 80 条 IO 测试 |
| sdk/cep-sdk-py/ | 同一份契约的 Python 实现，snake_case 形态，只依赖 `pyyaml`。它的存在意义是当第二个意见，不是手工同步的移植 | 已交付；160 条契约用例 + 119 条 pytest + 差分测试 |
| runtime/agentscope/ | 第三个 Runtime，基于 AgentScope 2.0.13。它是「中间表示到底中不中立」的真正考题：Python 宿主、自己的工具命名约定、自己的权限模型 | 已交付；71 条 pytest、11 步断言式演示；**真模型对话未跑通**（演示用一个 85 行的 `ChatModelBase` 替身） |
| cli/ | 能力通道一：`@cep/cepctl` 命令行，纯 ESM 零依赖，`health`／`resolve`／`invoke`／`manifest`／`manifests`／`demo` 六个子命令把 08 文档的链路做成可脚本化的入口（退出码 0／2／3／4 分别表示成功／用法错误／业务错误／不可达） | 已交付 |
| mcp-server/ | 能力通道二：`@cep/cep-mcp-server`，JSON-RPC 2.0 over stdio 的 MCP 服务端，把三类能力暴露成 `query_metric`／`query_ontology`／`search_kb` 三个只读工具（stdout 只走协议帧，日志全走 stderr；CEP 不可达时进程不退出） | 已交付 |
| skills/ | 能力通道三：`skills/cep-timeliness-analysis/SKILL.md`，把「华南区域转运时效下降」场景固化成可复用技能，规定取上下文、调工具与输出纪律（evidence／hypothesis／limitations 三分，taint 只作证据） | 已交付 |
| var/ | 运行态产物：var/manifests 存 Manifest 账本（JSONL），var/eval-runs 存评测批次结果 | 运行期生成，不入库 |
| .cep-runtime/ | 隔离的 DSH_HOME：profile、node_modules 与 `run.sh` 由 `make runtime-install` 生成，**绝不触碰用户真实的 ~/.dsh** | 运行期生成，不入库 |
| 根目录文档 | 调研、架构、PRD、白皮书、周交付评审与终验收报告等项目文档，编号 01 至 15 | 持续维护 |

service/ 内部结构：

| 路径 | 职责 |
| --- | --- |
| service/cep/core/errors.py | 统一错误码与错误说明，非法输入返回可操作的错误信息 |
| service/cep/core/ids.py | ULID 生成，用于 Spec 与 Manifest 的稳定标识 |
| service/cep/core/jsonl.py | 追加式 JSONL 账本读写，Manifest 只追加不修改 |
| service/cep/core/types.py | 共享枚举（关键度、敏感度、证据权威性、Spec 状态） |
| service/cep/spec/models.py | Pydantic v2 模型与 V1 至 V8 校验规则 |
| service/cep/catalog/ | 工具、度量、提示词三个配置目录的装载、校验与查询（W2） |
| service/cep/resolver/ | 场景解析：L1 至 L4 优先级链、关键词与实体打分、R1 至 R5 规则（纯函数，W2） |
| service/cep/router/ | 语义路由：A1 至 A6 六步，产出 RouteDecision（纯函数，W2） |
| service/cep/builder/ | 上下文组装：B1 至 B7 七步，产出 ContextBundle，不计算 token（纯函数，W2） |
| service/cep/pipeline.py | 五步流水线的进程内编排，三个标识由调用方注入，不写任何状态（W2） |
| service/cep/provider/ | Provider 基类与三个实现：Fragment／ProviderRequest／ProviderResult 契约、夹具装载、按 scope 与口径筛条目、注册表（W3） |
| service/cep/manifest/ | 追加式账本：主记录与回写事件一行一条、按 id 检索与索引、从流水线产物构造记录（W3） |
| service/cep/eval/ | 基线评测：评测集装载、按用例类型构造执行条件、逐条执行与判定、中文／JSON 报告、追加进 var/eval-runs 账本（W6） |
| service/cep/api/ | 6 条 HTTP 路由、请求头鉴权依赖、异常到错误体的映射、应用工厂（W3） |
| service/scripts/export_openapi.py | 导出 openapi.json 并做逐字节漂移检查（W3） |
| service/tests/ | 校验规则、模型契约、解析／路由／组装、Provider 与账本、HTTP API、Profile 编译与四个新端点、Provider 通道声明与 Profile 新字段契约、评测执行器与快照回归的测试用例，共 268 例 |
| openapi.json | 仓库根的 HTTP 契约文件，前端据此生成类型（W3） |

client/ 内部结构（W4 交付，零构建依赖）：

| 路径 | 职责 |
| --- | --- |
| client/package.json | 只有两个 devDependency：openapi-typescript（生成类型）与 typescript（tsc --noEmit 做类型门禁）；运行时依赖为零 |
| client/tsconfig.json | 只服务 tsc --noEmit；strict 全开，types: [] 让 src 只见 Web API（Node 全局不泄漏进生产代码） |
| client/src/index.ts | 公共入口：只导出 CepClient、三层错误与生成的契约类型，不做实现 |
| client/src/client.ts | CepClient 六个方法（healthz／resolveContext／listManifests／getManifest／attachRuntimeUsage／invokeTool），共用一个私有 _request 统一处理 URL 拼接、请求头、超时、状态码、JSON 解析与错误映射 |
| client/src/errors.ts | 三层错误类型：CepApiError（服务端按契约返回）、CepTransportError（请求没走完）、CepContractError（不符合契约）；CepApiError 带 needsUserAction 与 isConfigFault 两个分流属性 |
| client/src/types.generated.ts | 由 openapi.json 生成，**不手写**；手工覆盖会被 gen-check 的生成头校验拦住 |
| client/src/.openapi.sha256 | 契约指纹（sha256），漂移检查的基准，必须入库 |
| client/scripts/gen-check.mjs | 比对 openapi.json 的 sha256 与指纹，并校验生成文件的头部标记；任一不符即 exit 1 并给出重生成命令 |
| client/scripts/run-tests.mjs | 用例数守卫：从 TAP 输出统计用例数，低于 26 即失败，防 glob 未匹配时「0 用例 exit 0」的假绿 |
| client/test/client.test.ts | 23 例单元测试：假 fetch，锁请求头、URL 拼接、错误映射、四个错误码的分流矩阵、身份字段拦截（含嵌套路径） |
| client/test/integration.test.ts | 8 例集成测试：自己 spawn 真实 uvicorn 子进程，覆盖六个接口的真实往返 + 两个负向（缺身份 401、零能力域 403） |
| client/test/node-builtins.d.ts | 为 node: 内建模块写的最小类型声明，只给测试用（因为 tsconfig 设了 types: []） |

runtime/ 内部结构（W5 交付，独立运行时）：

| 路径 | 职责 |
| --- | --- |
| runtime/dsh/package.json | `@cep/cep-runtime` 私有包：`dsh.bundle.patch` 指向 `cordis.patch.yml`，导出入口 `src/index.js` |
| runtime/dsh/cordis.patch.yml | bundle patch：在 `@deepseek-ai/dsh-base` 之上改人格、关标题 LLM、关 HMR，插入 `sdk-app-startup`／`sdk-jsonrpc-server`／`cep-context` 三行；六个 config 字段全部由 `CEP_*` 环境变量覆盖 |
| runtime/src/index.js（1281 行） | `cep-context` 插件，SDK 改造后只做宿主接线：① 按 `MountPlan.stableSections` 加 Skill 正文逐段注册稳定段；② 工具全局注册，并在 `agent/created` 里按 `MountPlan.allowedTools` 调 `restrict({ allow })`；③ 在 `agent/pre-step` 带 `prepend: true` 注入回合段，纯本地渲染、零回源；④ 配置归一化、双通道日志、消息工厂与关停 disposer。留下的判据只有一个：这段代码换到 Claude 宿主上还成立吗 |
| runtime/src/sdk.js（60 行） | SDK 入口：适配器唯一允许从中拿宿主无关能力的地方，换 SDK 版本只改这一个文件。它重新导出七个核心函数、三个适配器助手、通道执行器与错误类型 |
| runtime/src/roots.js（72 行） | 宿主路径与环境事实：唯一允许知道「仓库在哪」的文件。路径从本文件自身位置推导（整个目录会在开发机、CI、容器挂载点之间搬动），子进程环境只留 `PATH` 与 `HOME`（裁决 D3——不是少给点，是堵住一条凭据泄露路径） |
| runtime/src/ledger.js（178 行） | 本地账本接线：字段集、摘要算法、按日分目录、幂等重试、关停前最后一次回传都在 SDK 的 `createLedger` 里；留下的是回传走哪条传输通道（`cep-client.js`），以及 `manifest_id` 怎么生成——这个标识必须同时进到「在记录存在之前就已渲染好」的回合段 |
| runtime/src/profile.js（491 行） | Profile 门面：网络、ETag、304、磁盘缓存与离线回落都是 SDK 的 `fetchProfile`；留下的是本运行时对 Profile 的形态要求（缺字段拒绝启动）、告警文案、三态新鲜度判定（`stalenessOf`），以及把 SDK 错误翻成本地错误类——按形态判定而不是按原型链，因为被当成网络抖动的 403 会静默降级而不是阻断 |
| runtime/src/provider.js（275 行） | Provider 读取入口：`mcp`／`cli` 由 SDK 的通道执行器执行，`skill` 由 `loadSkillBodies` 读正文，因此这里只剩「经 CEP 代理直读」这条旧路——它需要本运行时的 capability 凭证与传输层。三条显式拒绝分支把「用错通道」与「通道坏了」区分开 |
| runtime/src/scene-resolver.js（298 行） | 本地场景解析：按 `Profile.intent_rules` 做确定性子串匹配（关键词＋实体），零命中沿用上一次成功场景，再无历史才用配置场景兜底；每次解析都留下 `rule_id`／`keywords`／`entities`。**这是适配器里唯一还直接读 Profile 字段名的地方**（已在 DECISIONS.md 记录无法下沉的原因） |
| runtime/src/capability.js（278 行） | 能力凭证客户端：`POST /v1/capability-tokens` 换票、到期前续签、票据缓存在内存 |
| runtime/src/cep-client.js（501 行） | 兼容链路的 CEP 客户端：`createCepClient`、`CepApiError`（CEP 给了结论，必须上抛）、`CepUnavailableError`（没问出答案，是降级信号）、12 个业务码到 10 个处置动作的映射 |
| runtime/dsh/scripts/install.mjs（369 行） | 安装器：生成隔离 profile、`pnpm install`、写 `run.sh`，装完自动 `--dump-config` 断言 `cep-context` 与 `sdk-jsonrpc-server` 两行装配 |
| runtime/dsh/scripts/smoke.mjs（388 行） | 真内核冒烟（W6）：真起 profile、真发 `initialize` 并断言 `serverInfo.name=deepseek-harness-sdk-runtime`、再发 `shutdown`；`DSH_HOME` 由 Makefile 钉到隔离 home |
| runtime/dsh/scripts/verify-decoupled.mjs（526 行） | 解耦验收：自起临时服务，**以服务端访问日志为证据**分五段断言「挂载期 1 次回源、对话期 0 次回源、取数走直连、离线可用缓存启动」，退出码 0 即全部通过 |
| runtime/dsh/test/profile-client.test.mjs（345 行） | Profile 客户端：ETag／304、缓存落盘与读回、`schema_version` 不匹配即拒绝、CEP 不可达时的离线路径 |
| runtime/dsh/test/scene-resolver.test.mjs（205 行 / 10 例） | 本地解析：关键词、实体、零命中回落上一次、命中其他场景时切换、空任务不抛错、同分按声明顺序 |
| runtime/dsh/test/provider-client.test.mjs（400 行） | 取数分派：直连与代理两种模式、凭证续签、scope 与场景来源校验、错误分流 |
| runtime/dsh/test/channels.test.mjs（373 行） | 拆分后通道套件的「宿主那一半」：经过 `apply` 之后，`mcp` 工具真的被注册并真的拉起子进程取回片段；`skill` 正文真的进稳定段且不产生可调用工具；未声明通道真的回落到 `providers/{id}/read`；认不出的通道被跳过并告警而其余工具照常；Skill 被当取数通道调用时明确报错 |
| runtime/dsh/test/channels-sdk.test.mjs（682 行） | 同一拆分里的「SDK 那一半」，直接对着 `sdk/cep-sdk-ts` 断言：握手、`tools/list`、连接复用、崩溃重拉、参数模板、超时掐进程、错误包装。两个零依赖替身让它不碰网络；用例编号沿用拆分前的序号，旧引用继续有效 |
| runtime/dsh/test/manifest-ledger.test.mjs（456 行） | 本地账本：字段与服务端 schema 一致、落盘路径、批量回传、幂等与重试 |
| runtime/dsh/test/offline-profile.test.mjs（685 行） | 离线启动：CEP 不可达时用缓存 Profile 挂载、告警文案、无缓存时的占位段 |
| runtime/dsh/test/turn-profile-memory.test.mjs（534 行） | 多轮对话：第三轮零命中仍按第一轮场景注入、账本 `profile` 字段随场景切换 |
| runtime/dsh/test/cep-context.test.mjs（714 行） | `node:http` 桩 CEP + 手写 ctx 桩，桩按 DSH 真源码的强制校验（output 必填、JSON Schema 子集、restrict 只认全局名）拒绝非法输入；含三轮跟随对话用例 |
| runtime/dsh/test/cep-client.test.mjs（473 行 / 20 例） | 假 fetch：请求头、URL 拼接、错误映射、12 码表 |
| runtime/dsh/test/spec-switch.test.mjs（807 行 / 4 例） | 两个场景各挂载一次：`timeliness-analysis` 注册 `query_metric`／`query_ontology`／`search_kb`，`complaint-analysis` 只剩 `query_metric`／`search_kb`，差集恰为 `query_ontology` |

cli/、mcp-server/ 与 skills/ 对应 08-CEP平台完整流程案例说明.md 的三条能力通道，覆盖三类使用者：

| 通道 | 交付物 | 谁在用 | 与 08 文档的对应 |
| --- | --- | --- | --- |
| CLI | cli/（cepctl） | 工程师、运维 | 没有 Agent、没有图形界面时走完同一条链路，逐阶段打印真实数据以留痕 |
| MCP | mcp-server/ | Agent 宿主集成方 | 阶段 4 下发的工具在阶段 7 由主模型按需调用，即 08 文档的 just-in-time 取数 |
| Skill | skills/cep-timeliness-analysis | 模型本身 | 阶段 7 的输出约束（每条判断带来源、证据与假设分开、不凭记忆给口径）落成可复用技能 |

三条通道打同一组接口（`POST /v1/context/resolve` 与 `POST /v1/tools/invoke`），读同一份 Spec 与同一本账本；
三者的结论必须一致，不一致即缺陷。逐条命令与真实输出的操作手册见 14-三通道案例演示运行说明。

> **别把两套「三通道」混成一套。** 上面这张表讲的是 **CEP 的能力供给三通道**（CLI／MCP／Skill）——回答「Agent 怎么接 CEP」。Provider 通道化之后还有另一套 **Provider 的接入三通道**（`channel` 取 `mcp`／`skill`／`cli`，另有 `http` 调试通道）——回答「CEP 怎么描述上游 Provider」。两者方向相反、载体不同（前者是三个交付物，后者是 Profile 里的 `channel` 加 `channel_config`），可以同时生效。完整的对照表与关系图见 14 文档 §6.1～§6.3，架构口径见 11-架构设计 V3.2 §3.6。

cli/ 与 mcp-server/ 内部结构（零运行时依赖，均用仓库根 Makefile 的 `make cepctl`／`make cli-test`／`make mcp-test` 驱动）：

| 路径 | 职责 |
| --- | --- |
| cli/src/main.js（2002 行） | 参数解析、六个子命令、中文分块输出与 `--json` 双形态、错误分三条路映射到退出码；turn 段越界检查（把预载业务知识当缺陷打警告） |
| cli/src/cep-client.js | 零依赖 CEP 客户端：`CepApiError`（服务在但给出否定结论，必须上抛）与 `CepUnavailableError`（没问出答案，属环境问题） |
| cli/test/cli.test.mjs | 假 fetch 与内存 sink：锁退出码、帮助文本、表格宽度、`--json` 不夹带说明、turn 段校验 |
| mcp-server/src/server.js | stdio 主循环：逐行读帧、串行化处理、EOF 后等排空再退出；就绪与诊断只写 stderr |
| mcp-server/src/mcp-protocol.js | JSON-RPC 2.0 帧解析与回帧：`initialize`／`tools/list`／`tools/call`，畸形帧回 parse error 但不影响后续帧 |
| mcp-server/src/tools.js | 三个工具的定义与执行：参数校验、把 CEP 片段渲染成三段式来源行（来源／版本／生效日）、taint 片段行首标 `[不可信证据]` |
| mcp-server/src/cep-client.js | 与 cli 同构的零依赖客户端（两个包各自独立，互不 import），错误映射措辞按「给模型看」重写 |
| mcp-server/test/protocol.test.mjs | 协议层与工具层测试：握手、工具清单、参数非法、CEP 不可达时回 isError 而不退出 |

## 2. 快速开始

前置条件：Python 3.12（服务端固定使用 service/.venv 内的解释器，不要用系统 python3）。

安装依赖（虚拟环境已存在时自动跳过）：

```bash
make install
```

校验配置目录下的全部 Spec 与资产，非法项直接报错（当前输出 14 通过 0 失败）：

```bash
make validate
```

运行测试套件（当前 **268** 个用例：profile 36、core 32、spec_models 25、provider_declaration 23、cli 20、manifest 19、api 19、provider 18、registry 17、spec_measures 13、router 12、pipeline 10、resolver 9、eval 8、builder 7，合计 268，含 3 份逐字节快照回归）：

```bash
make test
```

执行基线评测集（**3 条门禁**：正常组装／越权拦截／关键缺失阻断；门禁不通过时退出码 1）：

```bash
make eval        # 中文报告 + 追加 var/eval-runs/<日期>/<run_id>.jsonl
make eval-json   # 标准输出只有 JSON，便于 jq 或 CI 解析
```

重新生成快照基线（仅在基线缺失或有意变更产物时使用）：

```bash
make snapshot
```

快照采用「基线缺失即失败」的策略：`make test` 发现基线不存在会直接失败并提示人工复核，只有显式执行 `make snapshot`（内部设置 `CEP_UPDATE_SNAPSHOT=1`）才会写入新基线，避免 CI 里出现「只有一条 skip 提示」的假绿。

启动本地 API（工厂模式，端口 8010；未安装 uvicorn 时优雅跳过并提示）：

```bash
make api
```

导出 HTTP 契约到仓库根 `openapi.json`（当前 10 条路径、10 个操作、32 个 schema、2 个 securityScheme、2495 行），并检查契约漂移：

```bash
make openapi         # 重新生成 openapi.json
make openapi-check   # 只比对，不一致即退出码 1
make api-test        # 只跑 API 层（当前 19 个用例）
```

起服务后可直接 curl（身份只走请求头，请求体不接受任何身份字段）：

```bash
curl -s http://127.0.0.1:8010/healthz
# {"status":"ok","specs_loaded":1,"profiles":["timeliness-analysis"],"providers":["metric_platform","ontology","rag"]}

curl -s -X POST http://127.0.0.1:8010/v1/context/resolve \
  -H 'Content-Type: application/json' \
  -H 'X-CEP-Principal: sub:u-demo@sf' \
  -H 'X-CEP-Scopes: metric:read:sc,ontology:read:logistics,rag:read:kb' \
  -d '{"agent_id":"agent-demo","session_id":"sess-demo-001","task":"华南区域转运时效下降，帮我分析原因","scene_hint":"timeliness-analysis"}'
```

`X-CEP-Scopes` 的取值必须与 `config/tools/catalog.yaml` 里声明的 scope 精确一致。两种失败要分清：**一个 scope 都不给**是平台级准入被拒，返回 **403 `PERMISSION_DENIED`**（该找权限管理员）；**只缺了关键来源的 scope** 是数据不可达，返回 424 `CRITICAL_CONTEXT_MISSING`（该找数据源负责人）。两种都会落一条 `outcome: blocked` 的拦截记录。回写运行时用量走 `/v1/manifests/{manifest_id}/runtime-usage`，只接收网关实测值，CEP 自己不算 token——该接口是网关专用入口，主体必须在白名单（`svc:model-gateway`／`svc:cep-runtime-adapter`）内，缺身份 401、非白名单 403，且判定在写账本之前。账本的两个读接口同样要求 `X-CEP-Principal`：账本里有用量、失败分布与场景调用规模，读权限的要求高于写入。

其他命令：

```bash
make help     列出所有可用命令
make lint     静态检查（未安装 ruff 时优雅跳过并提示）
make clean    清理 __pycache__ 与 .pytest_cache
```

客户端（TypeScript，W4 已交付）：

```bash
make client-install   # 安装客户端依赖（pnpm install，只用两个 devDependency）
make client-gen       # 由 openapi.json 重新生成 types.generated.ts 并写入契约指纹
make client-check     # 漂移检查（sha256 指纹 + 生成头）+ 类型检查（tsc --noEmit）
make client-test      # 单元 + 集成共 31 个用例（23 单元 + 8 集成），含用例数守卫与退出码传播
make client-verify    # 一条命令验完上面全部（漂移 + 类型 + 用例）
```

参考 Agent Runtime（W5 已交付，W6 补冒烟）：

```bash
make runtime-install   # 安装隔离 Runtime：生成 .cep-runtime/ 下的 profile、pnpm install、写 run.sh、自动装配断言
make runtime-dump      # 打印 cep-runtime profile 的装配树（--dump-config）
make runtime-check     # 校验装配树含 cep-context 与 sdk-jsonrpc-server（缺则 exit 1）
make runtime-smoke     # 真内核冒烟：真的拉起 profile 走一遍 initialize 与 shutdown 握手（失败即 exit 1）
make runtime-test      # 运行 Runtime 测试（node --test，113 例，含用例数守卫）
make runtime-verify    # 依次跑 runtime-check、runtime-smoke、runtime-test
```

`runtime-check` 与 `runtime-smoke` 的分工要分清：前者只在 `--dump-config` 的装配树里 grep 两行插件名，哪怕 apply 阶段抛错、哪怕 JSON-RPC 服务起不来，那两行字照样在，断言照样通过；后者把 profile 当进程真的拉起来，真的走 NDJSON 上的 `initialize` 握手并等内核回 `serverInfo`，再 `shutdown` 优雅关闭。装配错了、路由不对、传输断了，只有后者会红。

**⚠️ 运维必读：改过 `runtime/` 下任何文件后，必须重跑一次 `pnpm install --force`。** pnpm 把 `file:` 依赖硬链接进 store，不重装的话新代码不会进 profile 的 `node_modules`，你会对着「改了没生效」排查半天。最省事的做法是直接重跑：

```bash
cd .cep-runtime/profiles/cep-runtime && pnpm install --force
# 或者更彻底：make runtime-install 之后再跑一次带 --force 的安装
```

**Node 24 原生跑 TypeScript，不需要构建步骤**（类型剥离），测试用内置 `node:test`，运行时零依赖（原生 `fetch`）。代价是**类型剥离不做类型检查**，所以必须单独跑 `tsc --noEmit`——这一步已包含在 `make client-check` 与 `make client-verify` 里，不要只跑 `node xxx.ts` 就认为类型没问题。详细取舍见 §3.4。

等价的直接调用方式（与 make 行为一致）：

```bash
cd service && .venv/bin/python -m pytest -q
```

## 3. 已交付范围

W1 至 W6 全部交付：W2 已按 11 号评审的 5 项问题（G1、G2、G3、G6、S1）收口；W3 起引入真实 IO（文件账本与 HTTP 边界）；W4 补齐 TypeScript 客户端与类型生成，把鉴权写进 OpenAPI 契约；W5 交付独立的 CEP 参考 Agent Runtime；W6 把基线评测集变成可执行门禁、并用真内核冒烟补上「装配真能起来」的证据。当前代码覆盖「上下文定义 → 场景解析 → 能力供给 → 组装 → 取数 → 留痕」六步全链路，收官判定见 13-六周交付评审与终验收记录。

### 3.1 W1：配置体系与 Spec 校验

W1 的目标是配置体系加 Spec 校验，出口标准是「非法 Spec 启动即报错，合法 Spec 输出 LoadedSpec」。

交付内容：

1. config/ 全套 YAML：场景定义、来源声明、预算、渲染、策略与记忆策略；
2. cep.spec：Pydantic v2 模型与 V1 至 V8 校验规则，装载阶段即生效；
3. cep.core：错误码、标识符、JSONL 账本与共享枚举；
4. 测试：覆盖每条校验规则的通过与拒绝路径。

V1 至 V8 校验规则（规则编号沿用架构决策编号）：

| 规则 | 约束 | 拒绝示例 |
| --- | --- | --- |
| V1 | 所有模型禁止额外字段；旧预算字段名一律拒绝，并提示正确字段名 | 出现 max_tokens 或 output_reserve_tokens，应改用 max_input 与 output_reserve |
| V2 | budget.max_input 必须大于 budget.output_reserve | max_input 为 8000、output_reserve 为 8000 |
| V3 | sources 至少一项 criticality 为 critical，落实关键事实 Fail Closed | 全部来源都是 optional |
| V4 | rendering.turn 只允许 task_context；业务知识必须放进 rendering.tools | turn 中出现业务知识条目 |
| V5 | rendering.tools 与 rendering.turn 不允许有交集 | 同一条目同时出现在两处 |
| V6 | budget.degrade_order 每项须能对上 sources 的 purpose，或属于保留字 optional_memory 与 important_case_summary | degrade_order 指向一个不存在的 purpose |
| V7 | apiVersion 恒为 cep/v3，kind 恒为 ContextSpec | apiVersion 写成 cep/v2 |
| V8 | effective_from 与 effective_to 同时存在时，from 不得晚于 to | effective_from 晚于 effective_to |

### 3.2 W2：解析、路由与组装

W2 的出口标准是「固定输入产出固定 ContextBundle」，由一份逐字节快照与两处相等性断言锁定。三个核心模块都是纯函数，不读时钟（唯一例外是 Spec 生效窗口的日期判定）、不用随机数、不调模型、不发网络请求。

| 模块 | 职责 | 关键约束 |
| --- | --- | --- |
| service/cep/catalog/ | 装载工具、度量、提示词三个配置目录，提供「用途到工具」「任务到指标口径」的确定性查询 | 非法目录启动即报错，报错带文件路径与逐条字段定位 |
| service/cep/resolver/ | 按 L1 至 L4 优先级链把任务锁定到一个已发布 Spec，产出 resolved_profile、resolved_by、intent_candidates 与 corroboration | 显式场景不存在即报错不降级；最高分并列即澄清；零命中即拒绝 |
| service/cep/router/ | 按 A1 至 A6 六步把 Spec 收敛成 RouteDecision：保留哪些来源、锁定哪版口径、下发哪些工具 | 关键来源缺失即阻断；非关键来源剔除只降级并留痕；工具清单与鉴权结果一致 |
| service/cep/builder/ | 按 B1 至 B7 七步组装 ContextBundle：stable、turn、tools、on_demand、budget_declared、warnings、degraded | 业务知识不进 turn；稳定段缺失即阻断；只声明预算上限，绝不计算 token |
| service/cep/pipeline.py | 把五步串成一次进程内调用，装配六类配置资产 | 三个标识（bundle_id、manifest_id、route_id）全部由调用方注入，流水线不落盘 |

W2 新增的三类配置资产（工具目录、度量目录、提示词目录）与既有 config 一样走 Git 版本化，改配置即改行为，无需改代码。

### 3.3 W3：Provider、Manifest 与 API

W3 的出口标准是「接口可 curl、账本可 jq 查」。本轮只引入文件账本与 HTTP 边界两处真实 IO，三个 Provider 全部读 `config/fixtures/` 下的脱敏快照，**零网络调用**。

| 模块 | 职责 | 关键约束 |
| --- | --- | --- |
| service/cep/provider/ | 三个只读取数后端：指标口径（metric）、业务语义（ontology）、知识库（rag）；从夹具读条目、按 scope 与口径筛、映射成 Fragment | 它是 Agent just-in-time 调工具时的后端，**不是 CEP 预取数据的通道**；Fragment 不带 section、不进 ContextBundle.turn；无任何 token 字段（带 tokens 输入直接报中文错误）；rag 的投毒演示条目返回时如实标 `taint=True` |
| service/cep/manifest/ | 账本：一条记录一个 JSONL 文件（`var/manifests/<日期>/<manifest_id>.jsonl`），主记录一行、回写事件一行；reader 合并成视图；builder 从流水线产物构造记录 | 只追加不覆盖，历史行字节永不重写；主记录 `runtime_usage` 恒为 null，实测用量只能由网关以事件回写；builder 不取任何 token 数值 |
| service/cep/profile/ | Profile 编译与产物契约：`models.py` 定义十四个段落与逐字段校验（空的 `constraints` 直接拒绝、`spec_hash` 形态、`ttl_seconds` 上限），`compiler.py` 把 Spec 加三个配置目录编译成产物并签发 capability token | 三类产物归属在这里划清：Profile（可本地执行）／中心（编译签名、凭据轮转、token 签发）／移出（取数代理）。`channel` 必须命中白名单，非 `http` 通道必须有非空 `channel_config`——两条都在模型层拦，不留到运行时才发现 |
| service/cep/api/ | 10 条路由（resolve／Profile 编译／凭证签发／Provider 直读／工具取数／账本批量上报／账本列表／账本详情／用量回写／healthz）、请求头与 Bearer 双身份依赖、异常到统一错误体的映射、应用工厂 | 身份只走请求头与 Bearer 凭证，body 不接受身份字段；错误码分流（409 弹选择框、422 补场景、500 修配置、404 补资源）；契约由 `make openapi` 生成、`make openapi-check` 查漂移 |

三个 Provider 的 `evidence_authority` 取自 `config/providers/*.yaml` 的声明：metric 与 ontology 为 `authoritative`，rag 为 `official`。

鉴权与契约的两条边界需要明确记住：其一，请求头鉴权是 **MVP 降级方案**（只校验非空，不验凭证真伪），真实凭证体系在 W5 接入 DSH 时替换；其二，`openapi.json` 当前 10 条路径、10 个操作、32 个 schema、2 个 securityScheme，是客户端类型生成的唯一来源。

### 3.4 W4：TypeScript 客户端与类型生成

W4 的出口标准是「类型一致；客户端可调通全部接口」。本轮范围严格限定在 `client/`：没有 DSH 适配器、没有 MCP 服务端、没有引入构建工具，运行时依赖为零，开发依赖只有 `openapi-typescript` 与 `typescript` 两个。

| 模块 | 职责 | 关键约束 |
| --- | --- | --- |
| client/src/client.ts | 六个方法（healthz／resolveContext／listManifests／getManifest／attachRuntimeUsage／invokeTool）覆盖全部六条路由，共用一个私有 `_request` | URL 拼接、请求头、超时、状态码、JSON 解析与错误映射只实现一次；身份只走请求头，principal 未配置时不发空串（空串会让「忘记配置」被误判成「格式不对」） |
| client/src/errors.ts | 三层错误：`CepApiError`（服务端按契约返回）、`CepTransportError`（请求没走完）、`CepContractError`（不符合契约） | `CepApiError` 带 `needsUserAction` 与 `isConfigFault` 两个判别属性，把「该问用户」与「该修配置」的分流固化在客户端，调用方不必自己维护码表 |
| client/src/types.generated.ts | 由 `openapi.json` 生成，2506 行 | **不手写**；生成头校验会拦住手工覆盖，sha256 指纹会拦住「服务端改了契约、类型没重生成」 |
| client/scripts/gen-check.mjs | 契约漂移检查 | 三道闸门：sha256 指纹、生成头标记、`tsc --noEmit`；任一不过即 exit 1 并打印重生成命令 |
| client/scripts/run-tests.mjs | 用例数守卫 | 从 TAP 输出统计用例数，低于 26 即失败，防 glob 未匹配时「0 用例 exit 0」的假绿 |
| client/test/ | 23 例单元（假 fetch）+ 8 例集成（自起真实 uvicorn） | 单元锁请求头、URL、错误映射与四个错误码的分流矩阵；集成覆盖六个接口真实往返 + 两个负向（缺身份 401、零能力域 403） |

客户端怎么用（下面这段是实跑过的，对着真实 uvicorn 返回 `resolved_by: user_explicit` 与一个 `manifest_id`）：

```ts
import { CepClient, CepApiError } from './client/src/index.ts';

const client = new CepClient({
  baseUrl: 'http://127.0.0.1:8010',
  principal: 'sub:u-chenxf@sf',
  scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
  timeoutMs: 30_000,
  requestId: () => 'req-' + Date.now(),
});

try {
  const result = await client.resolveContext(
    {
      agent_id: 'agent-demo',
      session_id: 'sess-demo-001',
      task: '华南区域转运时效下降，异常率上升',
      scene_hint: 'timeliness-analysis',
    },
    { on_date: '2026-12-07' },
  );
  console.log(result.manifest_id, result.resolution, result.decision);
} catch (error) {
  if (error instanceof CepApiError) {
    if (error.needsUserAction) {
      // 该问用户：SCENE_AMBIGUOUS 弹选择框（候选在 error.details），SCENE_UNRESOLVED 要求补场景
    } else if (error.isConfigFault) {
      // 该修配置：SPEC_VERSION_INVALID，带上 error.requestId 报配置故障
    } else if (error.retryable) {
      // 运维退避重试
    } else {
      // 放弃并记录 error.code 与 error.details，不猜处置人
    }
  }
}
```

**Node 24 原生跑 TypeScript，没有构建步骤**：不需要 `tsx`／`ts-node`／打包器，测试用内置 `node:test`，HTTP 用原生 `fetch`。**代价是类型剥离不做类型检查**——`node xxx.ts` 能跑不等于类型是对的，必须单独跑 `tsc --noEmit`；这一步已包含在 `make client-check` 与 `make client-verify` 里。

`tsconfig.json` 刻意设 `types: []`，不让 `@types/node` 的全局泄漏进 `src`（客户端只依赖标准 Web API）；测试需要的 `node:` 类型另写在 `client/test/node-builtins.d.ts` 里。

**W4 的已知缺口**（详见 13 号评审报告，W6 复核状态）：测试管道的退出码问题**已在 W5 解决**（改为 `spawn` 拿子进程真实退出码，断言失败即 exit 1）；`bundle`／`resolution`／`decision` 三段仍是索引签名，客户端拿不到字段提示（未解决）；`ErrorBody.code` 仍无枚举（未解决）；CI 仍未接（未解决）。

### 3.5 W5：CEP 参考 Agent Runtime

W5 交付的是一个**独立的 CEP 参考 Agent Runtime**（`runtime/`），基于 DSH 内核（实测 0.2.3-alpha.2），**不是**装进用户 desktop profile 的插件。它在两个形态上合体：

| 形态 | 实现 | 用途 |
| --- | --- | --- |
| 独立 profile + 自有 bundle | `.cep-runtime/` 隔离 home + `cep-runtime` profile + `@cep/cep-runtime`（patch over `@deepseek-ai/dsh-base`） | 走 DSH CLI 起一个完整 Agent，人格、工具面、策略、生命周期都由 CEP 定义 |
| SDK JSON-RPC 协议服务 | 挂 `@deepseek-ai/dsh-sdk-app` + `@deepseek-ai/dsh-sdk-jsonrpc-server` | 供 CEP 或业务系统程序化驱动，**无 GUI 依赖**（stdout 专供协议帧，插件日志走 stderr） |

**它跟 CEP 服务的关系**：CEP 服务是**构建期编译器加凭据签发方**，Runtime 是**运行期执行者**。Profile 下沉改造之后，运行期不再每轮回源——挂载期拉一次 Profile，之后整场会话本地执行：

```mermaid
flowchart LR
  A["make api<br/>CEP 服务 :8010"] -->|"挂载期一次：GET /v1/profiles/{scene}"| B["cep-context 插件"]
  B -->|"① 稳定段（来自 Profile）"| C["systemPrompt.section"]
  B -->|"② 工具集（来自 Profile.tools）"| D["tools.register + restrict"]
  B -->|"③ 回合段（每 turn 本地渲染，零网络）"| E["agent/pre-step"]
  D -->|"模型显式调用时：签发凭证 + 直连"| F["POST /v1/capability-tokens<br/>POST /v1/providers/{id}/read"]
  B -->|"账本先落本地，退出时批量回传"| G["POST /v1/manifests/batch"]
```

三条通道的分工，改造后必须分清（否则会拿兼容链路的输出当主链路的证据）：

| 端点 | 谁在用 | 地位 |
| --- | --- | --- |
| `GET /v1/profiles/{scene}` | 参考 Runtime（挂载期一次） | 主链路入口 |
| `POST /v1/capability-tokens` | 参考 Runtime（取数前签发） | 主链路 |
| `POST /v1/providers/{id}/read` | 参考 Runtime（每次取数） | 主链路 |
| `POST /v1/manifests/batch` | 参考 Runtime（退出时批量回传） | 主链路 |
| `POST /v1/context/resolve` | cepctl、MCP 服务端 | 兼容链路（保留旧语义） |
| `POST /v1/tools/invoke` | cepctl、MCP 服务端 | 兼容层（Runtime 仅在显式打开 `cepToolProxy` 时回落） |

**怎么起**（三步，CEP 先起）：

```bash
# 1. 先起 CEP 服务（另开一个终端，端口 8010）
make api

# 2. 安装隔离 Runtime（生成 .cep-runtime/ 下的 profile + run.sh）
make runtime-install
make runtime-check          # 断言装配树含 cep-context 与 sdk-jsonrpc-server
make runtime-smoke          # 真内核冒烟：握手 + 优雅关闭（不需要先起 CEP 服务）

# 3. 起 Runtime
export DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
export DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh"
export CEP_SCENE_HINT=timeliness-analysis     # 缺省值已是它；换场景时才需要显式给
./.cep-runtime/run.sh
```

`run.sh` 会导出 `DSH_HOME=.cep-runtime`（**绝不触碰用户真实的 `~/.dsh`**）并 `exec` DSH 的 `lib/bin.js --profile cep-runtime`。它同时是一个 JSON-RPC 服务，握手与发问长这样：

```bash
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"cwd":"/绝对路径","provider":"deepseek-official","model":"deepseek-flash","approvalRequests":false}}
{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"sess-001","contentBlocks":[{"type":"text","text":"华南区域转运时效下降，帮我分析原因"}]}}
```

> **握手参数不是可选的**：`initialize` 必须显式给 `provider` 与 `model`，否则返回 `-32603 no adapter registered for provider "undefined"`（profile 里的 `agent-default-model` 不会被 SDK 握手读取）。

环境变量可覆盖 bundle 配置（全部在 `runtime/cordis.patch.yml` 里声明默认值）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CEP_BASE_URL` | `http://127.0.0.1:8010` | CEP 服务根地址（Profile 拉取与 Provider 直连共用） |
| `CEP_PRINCIPAL` | `sub:u-cep-runtime@sf` | 主体引用，写 `X-CEP-Principal` |
| `CEP_SCOPES` | `metric:read:sc,ontology:read:logistics,rag:read:kb` | 能力域 scope，逗号分隔；取值须与 `config/tools/catalog.yaml` 一致 |
| `CEP_SCENE_HINT` | `timeliness-analysis` | 缺省场景，同时是 Profile 的拉取入口；本地意图规则零命中且无记忆时用它兜底 |
| `CEP_AGENT_ID` | `cep_runtime_agent` | 发起解析的 Agent 标识 |
| `CEP_FAIL_OPEN` | `true` | CEP 不可用或业务错误时是否降级继续 |
| `CEP_TOOL_PROXY` | `false` | 置 `true` 时取数回落到 deprecated 的 `/v1/tools/invoke`（经 CEP 代理），仅迁移期用，解耦收益不生效 |
| `CEP_MANIFEST_AUTOFLUSH` | `true` | 本地账本定时回传开关；`false` 时只在退出时回传（离线调试用） |
| `CEP_HOME` | 代码根下的 `.cep-runtime` | Profile 缓存与本地账本的根；换 home 等于换一套缓存，不会把上次实验的产物当当前配置 |

**三个注入点**（职责严格分离，全部用真 API）：

| 注入点 | 时机 | 注入内容 |
| --- | --- | --- |
| `ctx.systemPrompt.section({ name, order, text })` | 挂载时一次 | 只放 `Profile.stable_sections` 的角色与场景约束 |
| `ctx.tools.register()` 全局注册 + `agent/created` 里 `agent.ctx.tools.restrict({ allow })` | 挂载时注册，每 agent 施加白名单 | 工具名来自 `Profile.tools[].name` 经固定 purpose 表映射 |
| `ctx.on('agent/pre-step', …, { prepend: true })` | 每 turn 一次，**纯本地渲染** | 只放 `manifest_id` + 工具清单与已固化的口径约束，**绝不注入片段正文** |

**两个必须知道的后果**：

1. **白名单的语义是「只保留列出的全局工具」**，所以施加后该 agent **只剩 CEP 工具**，原生 `bash`／`read` 被一并屏蔽。这是「业务知识只走 CEP 工具」的直接结果，不是缺陷；但反过来说，CEP 不可达时白名单不会被施加，工具面会翻转成「只有原生工具」。
2. **开箱即用不再静默降级**（这是改造顺手修掉的一个坑）：挂载任务固定为「CEP 参考 Agent Runtime 挂载：加载场景约束与工具清单。」，不含任何业务关键词。改造前 `sceneHint` 默认 `null`，两者叠加导致**任何全新安装都必然 `SCENE_UNRESOLVED`**——工具集为空、稳定段退化成占位，失败形态是「有一个 Agent 但什么都不会」，比装不上更难排查。现在 `CEP_SCENE_HINT` 缺省即 `timeliness-analysis`，全新安装直接可用。

真要复现改造前的降级形态（用于确认告警通道没坏），显式把场景指到一个不存在的值，或把 CEP 停掉；此时应看到：

```bash
[cep-context] warn：CEP 不可达，已用本地缓存 Profile 启动：场景=timeliness-analysis，缓存时刻=…，spec_version=1.0.0。继续使用的口径可能已过期，CEP 恢复后重启即可刷新。
```

CEP 在跑时，同一个进程的 system 消息里就能读到真实注入：

```text
你是一名 CEP（Context Engineering Platform）参考运行时里的时效分析 Agent … role_and_constraints …
[CEP 回合上下文] manifest_id：manifest_01M97WNEM99CMZBHZ0Z2D78PWZ 本轮可用业务工具（业务知识必须按需调用取回，本轮未预取任何片段）
```

**W5 的已知缺口**（详见 14 号评审报告，W6 复核状态）：`failOpen` 把 `CepApiError` 也降级的问题**已在 W5 收口**（`allowContinue !== true` 时直接上抛）；「测试只到桩层」**已在 W6 解决**（`make runtime-smoke` 真起 profile 并真发 `initialize`）；未实现 `ctx.tools.guard()`（未解决，等 CEP 出写工具）；12 个错误码在服务端、客户端、Runtime 三处各有一份，需人工同步（未解决，见 §3.10 与终验收报告第五节 R8）。

**解耦验收**：改造后运行期是否真的不回源，不能靠运行时自报，要靠服务端访问日志。仓库里有一个专门的脚本做这件事（自起临时服务、跑完自动关停、退出码 0 即全部通过）：

```bash
node runtime/scripts/verify-decoupled.mjs
```

它分五段断言：挂载期请求数恰为 1、三轮对话后仍是 1、第三轮零命中仍判对场景、第三轮口径版本未丢失、停掉 CEP 后仍能用缓存 Profile 挂载。实测输出与读法见 14 号手册第八章。

### 3.6 W6：基线评测执行器与真内核冒烟

W6 只做三件事，不新增业务功能：

| 交付物 | 位置 | 规模 | 作用 |
| --- | --- | --- | --- |
| 评测执行器 | `service/cep/eval/`（models／loader／runner／report／ledger） | 5 个模块 1424 行 + 包说明 96 行 | 按用例 `type` 构造执行条件（`normal` 全 scope、`permission_denied` 空 scope、`critical_missing` 只给非关键源 scope），结果追加 `var/eval-runs/<日期>/<run_id>.jsonl` |
| `eval` 子命令 | `service/cep/cli.py` | 约 100 行 | 打印中文报告或 JSON，退出码直接取门禁结论 |
| 基线评测集 | `config/eval/timeliness-regression.yaml` | 3 条 | AT-001 正常／AT-002 越权／AT-003 关键缺失；门禁口径是「零失败且零错误」 |
| 真内核冒烟 | `runtime/scripts/smoke.mjs` | 388 行 | 真起 profile、真发 `initialize`、断言 `serverInfo.name`、再发 `shutdown` |

**评测跑出的真实缺陷（这是 W6 最有价值的产出）**：首轮 AT-002 期望 `PERMISSION_DENIED`、实测 `CRITICAL_CONTEXT_MISSING`。根因是 `PERMISSION_DENIED` 在整条链路只有定义、没有任何发射点，A2 的「关键缺失」把「权限不足」的语义吞掉了。修复是 router 新增 **A0 准入判定**：零能力域 scope 时抛 `PERMISSION_DENIED`。分界依据是**处置人不同**——零能力域是「连门都没进」（找权限管理员），有部分能力域但 critical 源取不到是「进了门但数据不可达」（找数据源负责人）。影响：AT-002 由 `failed` 变 `passed`，HTTP 状态码由 424 变 403。细节见 09 计划 §5.6。

**评测集的一个有意取舍**：AT-004 `metric_conflict` 已移出 `cases`，改为文件末尾的「待覆盖场景」注释——MVP 的 `MeasureCatalog` 强制「同一指标恰一个 active 版本」，冲突态构造不出来；一条永久失败的用例会让门禁常年红，**而常年红的门禁等于没有门禁**。等引入多来源度量后再加回。

**冒烟的两个已知局限**：① 能证明 provider 路由可解析 + 协议握手通，**不能证明型号名正确**——把 `model` 写成不存在的值仍然 exit 0，因为 `modelInfo` 会就地合成元数据，`initialize` 不校验型号；② `make runtime-check` 只 grep 装配树两行字（即使 apply 抛错这两行也在），所以它不能替代冒烟。

### 3.7 Profile 下沉改造：从「每轮问平台」到「编译期下发、运行时自持」

改造前运行时每轮都要发 `POST /v1/context/resolve`，每次取数都经 `POST /v1/tools/invoke` 代理——CEP 事实上是 Provider 的数据代理，而四个 Provider 的 `acl_mode` 全是 `provider_side`，数据级授权本来就不在 CEP 手上，这层代理没换来权限收益，只换回了耦合。

改造后把场景配置编译成 Profile 下发，运行时自持执行。核心转变只有一句：**口径约束从「每轮从任务文本推导」变成「编译期固化的场景级常量」**。

| 维度 | 改造前（解释器） | 改造后（编译器） |
| --- | --- | --- |
| 运行期回源 | 每轮 1 次 resolve | 0 次（挂载期那 1 次除外） |
| 口径约束 | 每轮从任务文本推导，follow-up 句丢版本 | 编译期写入 `tools[].constraints`，每轮都在 |
| 场景解析 | 服务端无状态，只看一句文本 | 本地确定性匹配，零命中沿用上一次场景 |
| 取数 | 经 `/v1/tools/invoke` 代理 | 带 capability token 直连 Provider |
| 账本 | 服务端组装时写 | 运行时本地先落盘，退出时批量幂等回传 |
| CEP 角色 | 运行时依赖 | 构建期编译器加凭据签发方 |

**Profile 是 Spec 的编译产物，不是新配置层**：它没有自己的编辑面，真理源只有 Spec 一处。产物字段全部来自既有配置资产，不含任何本次任务的业务数据。确定性是产物契约：`spec_hash` 不含编译时刻，同一配置编译两次除 `compiled_at` 外逐字节一致——实测 `cep compile` 两次产物均 3046 字节、`spec_hash` 均 `sha256:bbac6db5…`。

**两个实测缺陷都已消除**（2026-12-08 实测，判据是解耦脚本的服务端访问日志与注入文本）：

| 缺陷 | 改造前 | 改造后 |
| --- | --- | --- |
| 多轮第三轮 `SCENE_UNRESOLVED` | 「那改善建议呢，按 SOP 该怎么做」零命中即拒绝 | 零命中沿用上一次成功场景，照常注入 |
| 第二轮 `definition_version=v2.3` 丢失 | 只剩 `require_source_uri` | 第 3 轮注入文本里 `constraints` 仍含 v2.3 与 `valid_from` |

**唯一无法用工程手段消除的取舍是 TTL**：`DEFAULT_PROFILE_TTL_SECONDS=300`、上限 `MAX_PROFILE_TTL_SECONDS=900`，它同时决定「Spec 变更多久生效」与「权限吊销多久生效」，两个诉求方向相反。因此没有做「推送失效」通知机制（会把耦合加回来），只用 TTL 加 ETag／304 条件拉取。**未实现**：「TTL 到期但 CEP 仍不可达」时该拒绝还是带告警继续，尚无定论，也未做评测用例。

实施记录（各期状态、硬数字、实现偏差）见 09-CEP平台MVP项目计划 §9.5.1；架构层的取舍与三类产物归属见 11-架构设计-V3.2-简化方案 §3.5。

### 3.8 第二轮：Provider 通道化 + 第二个 Runtime

第一轮把「工具与口径什么时候交给运行时」解决了（§3.7）。第二轮解决更上游的一段：**运行时凭什么能访问到 Provider**。

核心判断只有一句：**Provider 不是 HTTP 端点，它以 MCP／Skill／CLI 的原生形态提供访问能力**。因此 Profile 下发的是「怎么接」，不是「帮你取」：

| 字段 | 位置 | 实测取值（`timeliness-analysis`） |
| --- | --- | --- |
| `channel` | `tools[]` 与 `providers[]` | `mcp`（三个工具）；`providers[]` 覆盖 `mcp`／`mcp`／`skill`／`mcp` |
| `channel_config` | 同上 | `mcp` 给 `transport`／`command`／`args`；`skill` 给 `name`／`path`；都带 `root_hint: cep` |
| `debug_fetch_endpoint` | `Profile` 顶层 | `null`——当前没有任何 Provider 落在 `http` 通道，所以没有调试地址可给 |

三个必须一起看的实现约束：

| 约束 | 落点 | 为什么 |
| --- | --- | --- |
| 相对路径不在编译期转绝对路径 | 编译器只补 `root_hint` | Profile 要下发到别的机器，编译机上的绝对路径在那边不存在 |
| `capability token` 只在 `channel=http` 时使用 | `runtime/src/provider-client.js` 文件头写明 | `mcp`／`cli` 不经 CEP，附带 CEP 票据会让 Provider 误以为鉴权在 CEP 侧，反而放松检查 |
| 非 `http` 通道必须带非空 `channel_config` | Profile 产物校验 | 只给通道不给描述，运行时知道该用哪种宿主能力却无从接入 |

四条通道在运行时的实现：`runtime/src/channels/mcp.js`（最小 MCP 客户端，NDJSON 帧、连接复用、崩溃自愈）、`cli.js`（只拼参数、命令只能来自 Profile）、`skill.js`（注入稳定段，`invoke()` 一律报错）、`provider-client.js`（按 `channel` 分派与缓存）。第二个宿主侧对应 `runtime/claude/src/mcp-mount.js`，按「工具→Provider→接入端点」两级聚合——实测三个 Provider 聚成**一个** server 条目、**一个**子进程。

设计口径见 11-架构设计 V3.2 §3.6；落地数字与未实现项见 09-项目计划 §9.7；案例实跑见 18。

### 3.9 SDK 层：一份契约、两个实现、三个宿主

前两轮解决的是「把 Profile 交给运行时」。第三轮回答前两轮回答不了的问题：**运行时里哪些东西是与宿主无关的，归谁所有？**

到第三个宿主，重复变得可测，分歧也一样。每个适配器都把同样三段逻辑各写了一遍，而且各自写错了一条：

| 关注点 | 各宿主原来的写法 | 它是怎么坏的 |
| --- | --- | --- |
| 白名单闸门 | 一个比对全名；AgentScope 的 `get_tool` 要裸名，而 `list_tools` 返回 `mcp__server__tool` | 裸名匹配不上，白名单上有的工具被拒——或者反过来，**另一个** server 的全名被裸名匹中，请求发到了错的 Provider |
| 场景恒定的参数 | 每个宿主都得把 `MountPlan.toolArguments` 转成自己那套合并函数要的形状，其中一个把形状弄错了 | 默认参数静默没生效，工具就变成「在清单里、能调、每次都被判参数不合法」——读起来像「模型不会用工具」 |
| 读工具结果 | 三个宿主的 `content` 都是块数组；有一个按字符串取 `content.length` | `长度=0`，而证据就在数组里：一个伪装成功能故障的显示 bug |

这张表就是 SDK 存在的理由，也是它买到了什么的诚实度量：**它省掉的行数很少（DSH −3、Claude −17、AgentScope −35），它省掉的是上面这三类分歧。** 第四个宿主不再获得第四次写错的机会。

这一层是什么，实测：

| 模块 | 是什么 | 规模 |
| --- | --- | --- |
| `sdk/spec/` | 语言无关的契约：MountPlan schema、10 组 120 条可执行用例、`DECISIONS.md` 里 D1～D7 七条裁决、`API.md`、改造方案、拆分分析 | 4 份文档 + 1 份 schema + 10 份用例文件 |
| `sdk/cep-sdk-ts/` | TypeScript 实现：七个核心函数、三个适配器助手、MCP／CLI 通道执行器、规范化 JSON 与摘要。纯 ESM，零运行时依赖，无构建步骤 | 15 个文件 4947 行 |
| `sdk/cep-sdk-py/` | 同一份契约的 Python 实现，snake_case 形态，只依赖 `pyyaml` | 15 个文件 4965 行 |

**中间表示。** `buildMountPlan` 是从 Profile 到 `MountPlan` 的纯函数，13 个字段：`systemPrompt` 与 `stableSections`、按接入端点聚合的 `mcpServers`、`allowedTools`、`skills`、`cliTools`、`toolArguments`、`deniedTools`、`warnings`、`debugEndpoint`。没有一个字段是宿主 API；`translate(plan)` 是唯一与宿主有关的一步，写它就是适配器的全部工作。

让它值得存在的，是两条性质：

1. **纯函数是硬约束，不是风格。** 不读时钟、不碰文件系统、不发网络、不用随机数。因此 120 条用例可以只对计划的输出断言，也因此在用例红的时候能判断错在哪一侧：计划对，用例就是绿的，错在你的 `translate`。
2. **计划同时携带两种提示词形态**（裁决 D7）：`stableSections[]` 给分段注册、想复用前缀缓存的宿主（DSH），`systemPrompt` 给只收整段的宿主（Claude、AgentScope）。两者由同一条代码路径从同一份数据渲染，因此不会漂移。

**两种语言凭什么等价。** 不靠「两侧都跑通同一批用例」——那是必要条件，不是充分条件，因为两侧可以错得一模一样。硬证据是差分测试：同一批输入同时喂给两个实现，各自输出规范化 JSON，再逐字节比对。

| 段 | 输入 | 规模 | 结果 |
| --- | --- | --- | --- |
| A | 边界语料：`API.md` §1.2.1 的全部数字与字符边界 | 42 条 | 一致 |
| B | 随机嵌套 JSON，种子 20261214，嵌套 ≤ 5 层，BMP 之外的键 47 处，特殊数字 129 处 | 240 组 | 一致 |
| C | 来自 `127.0.0.1:8010` 的真实 Profile，五组 options | 5 组 | 一致 |
| D | 适配器助手语料（白名单闸门 201、参数视图 201、结果取文本 66） | 468 条 | 一致 |

只有这个测试能发现的四处分歧，在业务数据里全都看不见，现在都由用例钉住而不是靠评审：JavaScript 打 `1e-7` 而 Python 打 `1e-07`；`100` 与 `100.0`；键排序按 UTF-16 码元还是按码点，在 BMP 之外两者恰好相反；非 ASCII 转义还是原样。还有第五处更安静的：超过 2^53 的整数必须先当浮点处理，因为任何代码看到它之前，`JSON.parse` 已经把精度丢了。

**接第四个宿主多少钱。** 以第三个适配器（AgentScope，557 行非注释）为参照，第四个宿主估计在 450～600 行：

| 部分 | 非注释行 | 可共享？ |
| --- | --- | --- |
| MCP 配置翻译 | 126 | 否——每个宿主的配置形状都不同 |
| 编排（挂载／agent／调用／留痕／自检） | 139 | 否 |
| 取 Profile 与挂载 | 60 | 否 |
| 账本 | 53 | 否 |
| 入参中间件 | 47 | 否 |
| 结果取文本与证据提取 | 30 | 否 |
| 路径、门面、错误 | 102 | 否 |

验证，四条命令都在当前工作树上跑过：

| 命令 | 覆盖 | 实测 |
| --- | --- | --- |
| `make sdk-verify` | 120 条契约用例 + Node IO 测试 | 120 通过 / 65 通过 |
| `make sdk-py-verify` | 160 条契约用例 + Python IO 测试 + 差分测试 | 160 通过 / 119 通过 / 五段逐字节相同 |
| `make sdk-diff` | 只跑差分测试 | 42 / 240 / 5 / 468，逐字节相同 |
| `make agentscope-test` | 第三个宿主 | 71 通过 |

> 适配器里唯一还直接读 Profile 字段名的地方，是 DSH 的场景解析器（`profile.intent_rules`）；它记在 `DECISIONS.md` 里，是刻意安排的先后顺序，不是已经定下的边界。除此之外，宿主需要的一切都从接入计划里拿。

细节在哪：契约与它的数字见 [sdk/README.zh-CN.md](sdk/README.zh-CN.md)，接一个宿主的七步见 [sdk/ADAPTER_GUIDE.zh-CN.md](sdk/ADAPTER_GUIDE.zh-CN.md)，D1～D7 每条裁决连同两侧行为与依据见 [sdk/spec/DECISIONS.md](sdk/spec/DECISIONS.md)。

### 3.10 这个 MVP 的边界

**第一，用的是脱敏快照，不是真实数据。** `metric`／`ontology`／`rag` 三个 Provider 读的是 `config/fixtures/` 下的脱敏快照，零网络调用；所以「口径锁到 v2.3」「证据自带 `source_uri`」证明的是契约与链路正确，不是上游数据可用——真实接口一改字段，全部要重验。

**第二，身份是请求头自述，不是真实 IAM。** `X-CEP-Principal` 只校验「有值且非空」，不验签名、不判过期；`PERMISSION_DENIED` 也只在「一个能力域 scope 都没有」这一种情形可达，真实 IAM 下的行级 ACL 拒绝、凭证过期、跨租户越权一条都没覆盖。

**第三，三个 Runtime，但只有一个跑过真实推理。** 参考 Runtime 基于 DSH 内核（0.2.3-alpha.2）；第二个 Runtime（`runtime/claude/`）基于 Claude Agent SDK 0.3.337，它证明的是「同一份 Profile 契约能被一个默认值完全相反的第三方宿主持有并守住白名单」——进程能起、`system/init` 能拿到、MCP server 被报告为 `connected`、工具被加载。第三个（`runtime/agentscope/`，AgentScope 2.0.13）是带自己工具命名约定与权限模型的 Python 宿主；它证明的是接入计划能跨语言边界翻译，不证明模型行为——它的演示用的是一份 85 行的脚本化模型。

但**真实对话没有跑通**：本机无有效 Anthropic 凭据，`make claude-demo` 在阶段 4 停在 `Not logged in · Please run /login`（`authentication_failed`），Make 目标识别为环境边界并以 `0` 退出。因此「跨宿主端到端语义一致」这类结论仍然没有证据——能说的只有「契约被三个宿主持有」，不能说的照旧不能说。补全 `ANTHROPIC_API_KEY` 或 `ANTHROPIC_BASE_URL` 后重跑即可验证，本仓库不含任何凭据。

> 结论：这是一个**证明概念成立**的 MVP，不是生产可用的平台。完整的「证明了什么／没证明什么」两份清单与 18 项遗留，见 13-六周交付评审与终验收记录 第四章。



## 4. 过程文档

本仓库**只发布代码**。调研、架构方案、PRD、评审与验收等过程文档不随代码分发，需要时从内部知识库获取。

与代码强相关、看代码时随时会用到的是这几份（各章节正文里已按编号引用）：

| 文档 | 用来回答 |
| --- | --- |
| 09 CEP 平台 MVP 项目计划 | MVP 定位、六周里程碑、Profile 下沉改造基线 |
| 11 架构设计 V3.2 | 当前架构基线：能力供给模式、Profile 编译、Provider 接入通道 |
| 13 六周交付评审与终验收记录 | 四条成功标准判定、D1 至 D24 缺陷汇总、遗留清单 |
| 14 三通道案例演示运行说明 | CLI / MCP / Skill 的操作手册；§6 讲清「CEP 的能力供给三通道」与「Provider 的接入三通道」是两套不同的东西 |
| 18 Claude Agent SDK Runtime 案例 | 第二个宿主的实现与凭据边界 |
| 19 基于 CEP 实现 Agent 开发者指南 | 接入方视角：8 步实现、两宿主对照、契约缺口 |

`examples/minimal-agent/` 下的可运行骨架随代码发布，它是 19 号文档配套的实证材料。

## 5. 工程约定

1. 注释与错误信息使用中文，标识符使用英文；
2. 文档正文使用全角标点；
3. 所有 Python 命令必须使用 service/.venv/bin/python，禁止系统 python3；
4. Manifest 与 Spec 只追加不修改，保证可审计。
