# cep-sdk-ts

[English](README.md) | **中文**

CEP SDK 契约的 TypeScript 实现。

纯 ESM JavaScript，零运行时依赖，无构建步骤，要求 Node 20 以上。目录名带 `ts` 指的是「TS 那一侧」（与 `cep-sdk-py` 相对），不是源码语言——源码是 `.js`，直接运行。

## 把什么变成什么

    Profile（CEP 编译产出）  ->  MountPlan（与宿主无关）

`Profile` 是 CEP 服务从 Spec 编译出来的产物。`MountPlan` 说明「怎么把这份 Profile 挂进你用的那个 Agent 宿主」：要起哪些 MCP 服务、允许哪些工具、注入什么 system prompt、预填哪些参数。

所有宿主相关的判断到此为止。两个宿主消费同一份计划，各自用不同方式挂载。

## 怎么用

本包在仓库内，不发布到包索引。按路径引用：

```js
import { buildMountPlan, isToolAllowed, extractToolResultText } from '../../../sdk/cep-sdk-ts/index.js'
```

若接进 workspace，包名是 `@cep/cep-sdk-ts`。

## API

七个核心函数：

| 函数 | 作用 |
| --- | --- |
| `fetchProfile(opts)` | 拉 Profile：ETag 条件请求、磁盘缓存、离线兜底 |
| `buildMountPlan(profile, opts)` | 把 Profile 编译成 MountPlan。纯函数 |
| `mergeToolArguments(tool, callArgs, ctx)` | 合并场景默认参数与本轮参数，替换 `{task}` |
| `filterArguments(inputSchema, constraints)` | 只留工具 schema 接受的键 |
| `buildAllowlist(plan)` | 生成工具白名单 |
| `buildLedgerRecord(input)` | 构造一条账本记录 |
| `checkDecoupled(runtime)` | 断言挂载后运行时不再回源 |

三个适配器助手，存在的理由是让每个宿主不必各写一遍：

| 函数 | 作用 |
| --- | --- |
| `isToolAllowed(plan, name)` | 白名单闸门。全名与裸名都认，默认拒绝 |
| `toolArgumentView(plan, name)` | 把已合并的默认参数包成 `mergeToolArguments` 要的形状 |
| `extractToolResultText(value)` | 从工具返回里取出文本，不管宿主给的是什么形态 |

场景解析，服务多个场景的宿主都需要：

| 函数 | 作用 |
| --- | --- |
| `normalizeIntentRules(rules)` | 校验并归一化 Profile 下发的规则 |
| `matchIntent(task, rules)` | 确定性命中；零命中返回 `null` |
| `resolveScene(input)` | 命中、沿用上一次、用默认场景三种结局 |
| `intentRulesOf(profile)` | 从 Profile 取出规则 |

通道执行器，让宿主能真的把计划跑起来：

| 函数 | 作用 |
| --- | --- |
| `createMcpChannel(opts)` | MCP 客户端，支持 stdio 与 HTTP，连接可复用 |
| `createCliChannel(opts)` | 按模板执行声明过的命令 |

另外导出：`canonicalJson`、`contentDigest`、`fingerprint8`（摘要函数，与 Python 实现共享同一套算法）、账本写入器、以及各类错误类型。

## 最小用法

```js
import { buildMountPlan } from '../../../sdk/cep-sdk-ts/index.js'

const plan = buildMountPlan(profile, {
  pathRoots: { cep: '/srv/cep' },
  nodeExecutable: process.execPath,
  providerEnv: { CEP_BASE_URL: 'http://127.0.0.1:8010' },
  hostSupportsCli: false
})

plan.mcpServers     // 要起哪些服务
plan.allowedTools   // 模型可以调哪些工具
plan.systemPrompt   // 要注入的完整提示词
plan.stableSections // 同一份内容的段落形态
plan.warnings       // 哪些东西不会生效，明说
```

`buildMountPlan` 是纯函数：不读盘、不联网、不读时钟、不读 `process.env`。所有环境事实从 `opts` 传入。这是 Python 实现能用同一份输入算出逐字节相同结果的前提，也是契约用例能在两侧跑的原因。

例外是 `fetchProfile`、未注入 id 的 `buildLedgerRecord`、以及 `checkDecoupled`——它们确实要做事。见 `../spec/API.md` §1.1。

## 验证

仓库根目录：

    make sdk-cases    # 160 条契约用例
    make sdk-test     # 80 条单元测试

或在本目录：

    node scripts/run-cases.mjs
    node --test test/*.test.mjs

契约用例来自 `../spec/cases/`，与 Python 实现共用同一批。这里全绿只说明本实现符合契约，**不说明两个实现彼此一致**——后者由 `make sdk-diff` 检验。

## 本包不做什么

- **不接 LLM。** 它准备上下文与工具，从不调用模型。
- **不产宿主配置。** 它给 `MountPlan`，不给 `options.mcpServers` 或 `ctx.tools.register`。翻译计划是适配器的职责，且按宿主不同而不同，这是刻意的。
- **不预取数据。** 它只说有哪些工具、各自带什么约束。业务数据由 Agent 在需要时通过工具取回。

这些函数实现的契约见 `../spec/API.md`；那些不那么显然的行为背后的裁决见 `../spec/DECISIONS.md`；怎么在其上写适配器见 `../ADAPTER_GUIDE.zh-CN.md`。
