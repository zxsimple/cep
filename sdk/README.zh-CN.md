# CEP SDK —— 一份契约，两个实现，N 个宿主

[English](README.md) | **中文**

CEP SDK 夹在两样东西之间：一边是 CEP 编译出来的场景 Profile，一边是必须把这份 Profile 变成「能用的工具 + 一段 system prompt + 一条权限边界 + 一条账本事实」的宿主运行时。它之所以存在，是因为 DSH、Claude Agent SDK、AgentScope 三个宿主已经把同一批事情做了三遍，而且在大多数事情上给出了三个不同的答案。

这份文档写给「准备接第四个宿主」的工程师。它不是产品页：下面每个数字都是在本仓库实测的；SDK **没有**买到的东西写在 §8，分量和它买到的东西一样重。

## 0. 谁该读这份文档

如果你正准备把一个新的 Agent 宿主接上 CEP，并且想知道：

- 哪些活可以整块不写（§5）；
- 哪些活仍然得自己写，在三个已接入宿主上各要多少行（§8）；
- 怎么证明你写的这个宿主和另外三个行为一致（§7）。

那读这份就够了。第一次写适配器之前不需要读 `sdk/spec/`；等某条用例红了、你要判断「是契约错了还是我错了」的时候，再去读。

## 1. 问题：十处分歧，只有一处会崩

把 DSH 与 Claude 两套实现并排放在一起，得到十处具体分歧。其中七处必须裁决，记在 `sdk/spec/DECISIONS.md`（D1–D7）；另外三处是同一个 bug 被写了三遍。

| # | 关注点 | 实际发生了什么 | 裁决 |
| --- | --- | --- | --- |
| 1 | Skill 正文进提示词 | DSH 把 `SKILL.md` 正文注入稳定段；Claude 的提示词里根本没有 `skill` 这个词 | D1 |
| 2 | `constraints` 当工具入参 | DSH 按 `inputSchema` 过滤；Claude 把 `valid_from` 原样发过去，服务端每次都拒绝（`additionalProperties:false`） | D2 |
| 3 | stdio 的 `env` | DSH 把 `{...process.env}` 整个下发给每个 Provider 子进程；Claude 只给最小集 | D3 |
| 4 | 参数路径锚定 | DSH 把**每个**非绝对路径参数都拼到根上，`--port` 变成 `/repo/--port` | D4 |
| 5 | 端点签名 | 两端都排除 `root_hint`，于是同一段相对路径在两个根下被合并成一个 server | D5 |
| 6 | 账本时间戳 | DSH 写微秒，Claude 写秒 | D6 |
| 7 | 提示词形态 | DSH 逐段注册；Claude 只收一整段字符串 | D7 |
| 8 | 工具名归一 | 每个宿主自己配对全名 `mcp__server__tool` 与裸名 `tool`，各写一套 | §3.8.1 |
| 9 | 默认参数 | Claude 侧根本没应用 `toolArguments`，服务端只会回「参数不合法」 | §3.8.2 |
| 10 | 工具结果取文本 | 三个宿主都把块数组当字符串读，拿到长度 0，而数据明明在里面 | §3.8.3 |

这十处里有九处**从不抛错**。它们产出一个启动干净、回答自信、但结果是错的运行时——凭据泄露（3）、读错文件（4、5）、调用失败却看不出根因（2、9）、按时间排不动的审计记录（6）、模型引用了来源而取到的证据串是空的（10）。

这个不对称就是本仓库存在的全部理由。共享库省下的行数，正比于重复的代码量，而实测这个量很小（§8）；它省下的是**分歧**，正比于独立实现的个数，而分歧才是贵的那部分。

在 SDK 之前，重复本身长这样：

| 工作项 | DSH | Claude | AgentScope |
| --- | --- | --- | --- |
| `root_hint` 解析成绝对路径、替换裸名 `node` | 自己一个模块 | 自己一个模块 | 自己一个函数 |
| 按接入端点把 Provider 聚合成一个条目 | 自己一套 | 自己一套 | 复用 SDK 产物 |
| 算工具白名单 | 自己一套 | 自己一套 | 自己一套 |
| 合并默认参数、展开 `{task}` | 自己一套 | 缺 | 自己一套 |
| 按 `inputSchema` 过滤 `constraints` | 自己一套 | 缺 | 自己一套 |
| 拼 system prompt（含 Skill 正文） | 自己一套 | 部分缺 | 自己一套 |
| 构造账本记录 | 自己一套 | 自己一套 | 自己一套 |
| 工具名归一、结果取文本 | 自己一套 | 自己两套 | 自己一套 |

八行、三个宿主：同一批决定在三个地方各做一次，而没有任何人能说哪一次是对的。这就是 §2 要替换掉的状态。

### 1.1 同一个适配器以前长什么样

宿主适配器以前得自己回答上面全部问题，用的还是它自己的词汇，而且没有一个共享的「已挂载」定义：

```js
// a host adapter, before the SDK — every name below was host-specific
const bindings = await resolveProviders(profile)             // 1. which server owns which tool
const servers = {}                                           // 2. one entry per endpoint
for (const tool of profile.tools) {
  const cfg = tool.channel_config || {}
  const command = cfg.command === 'node' ? process.execPath : cfg.command   // 3. bare-node swap
  const args = (cfg.args || []).map((a) => path.isAbsolute(a) ? a : path.join(root, a))
  servers[...] = { type: 'stdio', command, args, env: { ...process.env, ...cfg.env } }  // 4. env
}
const allow = profile.tools.filter(isMcp).map((t) => 'mcp__' + ...)  // 5. allowlist
const prompt = profile.stable_sections.map(render).join('\n\n')       // 6. prompt
// 7. ledger, 8. self-check, 9. default args, 10. result text: all still to write
```

上面标号的十处，每一处都是两个宿主可能给出不同答案的地方，实际有六处真的不同。SDK 把这整块换成一次调用，并把分歧搬进 `DECISIONS.md`——在那里它只被论证一次，然后被用例锁住。

## 2. 解法：一个中间表示，不是配置生成器

```
Profile（CEP 下发）
        │  buildMountPlan(profile, opts)   ← 纯函数，不读盘
        ▼
MountPlan（宿主无关，13 个字段，schema 在 sdk/spec/mount-plan.schema.json）
        │  适配器翻译                       ← 你的代码，450~600 行
        ▼
宿主形状（ctx.tools.register / options.mcpServers / Toolkit）
```

关键词是「中间」。`buildMountPlan` **不**产出 Claude 的 `mcpServers`，也不产出 DSH 的工具注册调用；它产出「必须挂什么」，由适配器决定「挂到哪」。

这个顺序为什么不能反，三条理由都可以被证伪：

1. **核心会依赖每个宿主的 API。** 如果计划直接产宿主配置，接第四个宿主就要改核心，而且每个宿主专属字段都会渗进契约用例——那些用例就不再可能被第二种语言执行了。
2. **纯函数约束才是「两个实现可证等价」的前提。** `buildMountPlan` 不读盘、不读时钟、不读 `process.env`；所有环境事实——路径根、node 可执行文件、Provider 环境变量、宿主能力、deniedTools——都是显式 `opts`。只要有一处漏到参数表外面（比如用 `process.execPath` 解析裸名 `node`），TS 与 Python 就永远算不出同一份输出，整套用例立刻变成摆设。
3. **宿主能力差异应该是数据，不是分支。** DSH 支持分段注册、Claude 只收整段。与其把 DSH 降级到最小公倍数，计划同时带 `stableSections[]` 与 `systemPrompt`，两者由同一份数据生成（D7）。

`MountPlan` 共 13 个字段：`profileName`、`specVersion`、`specHash`、`systemPrompt`、`stableSections`、`mcpServers`、`allowedTools`、`skills`、`cliTools`、`toolArguments`、`deniedTools`、`warnings`、`debugEndpoint`。它们没有一个命名了宿主 API——这就是判据：如果你读到一个字段就能说出「这是哪个框架消费的」，那这份计划还不中立。

七个核心函数里只有两个允许碰外部世界：`fetchProfile`（网络与磁盘缓存）与 `checkDecoupled`（读运行时状态），其余五个都是纯函数。这个切分是刻意的：那两个由每种语言自己的测试覆盖，不进语言无关的用例（§7）。

## 3. 两个实现，一份契约

| 目录 | 是什么 | 文件数 | 行数（`wc -l`） |
| --- | --- | --- | --- |
| `sdk/cep-sdk-ts/` | Node 实现，纯 ESM JavaScript，零运行时依赖，无构建步骤 | 15 源码 / 9 测试 / 1 脚本 | 4947 源码 / 1372 测试 / 498 脚本 |
| `sdk/cep-sdk-py/` | Python 实现，只依赖 `pyyaml` | 15 包 / 11 测试 / 2 脚本 | 4965 包 / 1668 测试 / 1241 脚本 |
| `sdk/spec/` | 语言无关契约：schema、120 条用例、7 条裁决、API 文档、改造方案、拆分分析 | 4 份 md + 1 份 schema + 10 个用例文件 | 1534 md / 5968 json |

`sdk/ts/` 名字里有 ts，但里面没有 TypeScript：源码是 `.js`，既没有 `tsconfig.json` 也没有编译步骤，这正是它能保持零运行时、零构建依赖的方式。它要求 Node 20 以上（见其 `package.json` 的 `engines`）。

维护两个实现是成本，而且这笔成本是故意付的：Python 宿主没法 import 一个 JavaScript 库，而现有四个宿主里三个是 Python 或混合。另一种方案——一份实现加子进程桥——会把进程边界插在热路径（每次工具调用）正中间，那比重复更糟。

但两个实现会漂移，而且漂得不响：一侧改了合并顺序，另一侧没改，你得到的是「同一份配置在两个宿主里表现不同」——这是最难查的一类 bug。所以契约既不是源码也不是散文，而是 `sdk/spec/cases/*.json` 里 **120 条可执行用例**（两侧都必须过），外加一个**差分测试**：把同一份输入喂给两侧，比对规范化 JSON 的 SHA-256 是否逐字节相同。

两侧跑同一批用例**不算**等价证据：两侧可能以同一种方式出错，或者某条用例只覆盖了其中一侧实现的那一半行为。差分测试才是硬证据，因为它比对的是用例没有枚举过的输出。

| 段 | 语料 | 规模 | 结果 |
| --- | --- | --- | --- |
| A | `API.md` §1.2.1 的边界值（数字格式、UTF-16 排序、非 ASCII） | 42 条 | 逐字节相同，0 处不同 |
| B | 随机嵌套 JSON（种子 20261214，深度 ≤ 5，BMP 之外的键 47 处，特殊数字 129 处，非 ASCII 字符串 48 处） | 240 组 | 摘要一致，0 处不同 |
| C | 来自 `http://127.0.0.1:8010` 的真实 Profile，五组 options | 5 组 | 逐字节相同，0 处不同 |
| D | 三个适配器助手的输入（白名单 201、参数视图 201、结果取文本 66） | 468 条 | 逐字节相同，0 处不同 |

### 3.1 四个只有差分测试能发现的坑

这四条写在 `API.md` §1.2.1。读任何一侧的实现都看不出来——它们是「同一个操作，JavaScript 与 Python 默认语义不同」的直接后果。列在这里，是因为将来用第三种语言重写一遍的人会再遇到一次。

| 坑 | JavaScript | Python 默认 | 必须输出 |
| --- | --- | --- | --- |
| 数字格式 | `1e-7` | `1e-07` | `1e-7`（ECMAScript `Number::toString`） |
| 整数值浮点 | `100` | `100.0` | `100` |
| 键排序 | UTF-16 码元 | Unicode 码点 | UTF-16（在 BMP 之外两者相反） |
| 非 ASCII | 原样输出 | 不传 `ensure_ascii=False` 就转义成 `\uXXXX` | 原样输出 |

还有第五处更安静的：超过 2^53 的整数必须先按浮点处理，因为 JS 的 `JSON.parse` 本来就会丢精度。Python 实现若保留精确值，同一份 Profile 会算出另一个摘要。

## 4. 快速开始

三行伪代码就能概括「接了 SDK 之后适配器长什么样」：

```
profile = fetchProfile({cepBaseUrl, scene, principal, scopes, cacheDir})
plan    = buildMountPlan(profile, {pathRoots, nodeExecutable, providerEnv, hostSupportsCli})
host    = translate(plan)   // mcpServers → 宿主 MCP 配置；allowedTools → 宿主白名单；
                            // systemPrompt → 宿主提示词位；toolArguments → 调用期合并
```

`translate` 下面全是你的代码，上面全是 SDK 的。下面是对 `127.0.0.1:8010` 上 CEP 服务的真实一次运行，场景 `timeliness-analysis`：

```js
// #cep-sdk-ts — imports resolve from sdk/cep-sdk-ts/index.js
const profile = await fetchProfile({
  cepBaseUrl: 'http://127.0.0.1:8010',
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  scopes: ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
  cacheDir: '/tmp/cep-cache'
})
const plan = buildMountPlan(profile, { pathRoots: { cep: process.cwd() } })
```

```
source = revalidated | etag = "sha256:d165121e…" | stale = false
JSON.stringify(profile) carries source metadata = false
allowedTools = ["mcp__metric_platform__query_metric","mcp__metric_platform__query_ontology","mcp__metric_platform__search_kb"]
servers = ["metric_platform"]
skills = ["cep-timeliness-analysis"]
warnings = 0 []
stableSections = 1 | systemPrompt chars = 474
metric_platform = {"transport":"stdio","command":"node","args":["mcp-server/src/server.js"],"env":{}}
```

`source = revalidated` 说明第二次运行复用了 ETag、拿到 304，而调用方拿到的仍是一份完整 Profile。`source`／`etag`／`stale` 这些元信息挂在**不可枚举**属性上，所以 `JSON.stringify(profile)`（宿主很爱干这事）不会把它们写进 Profile 本体。

Python 侧从同一份 Profile 得到同样的值（`allowedTools` 逐字相同，`systemPrompt` 也是 474 字符），这正是 §3 想说明的事。

## 5. API：七个核心函数与三个适配器助手

### 5.1 七个核心函数

| 函数 | 它替你做了什么 | 纯函数 |
| --- | --- | --- |
| `fetchProfile` | 带 ETag 条件请求地拉场景 Profile、落磁盘缓存，CEP 不可达时回落到缓存——但绝不让旧缓存冒充当前口径 | 否 |
| `buildMountPlan` | ★ 把 Profile 变成宿主无关的计划并拼好 system prompt：端点聚合、服务名清洗、路径锚定、环境最小集、通道分派、提示词渲染 | 是 |
| `mergeToolArguments` | 按 `channel_config.default_arguments` < `argument_defaults` < 本轮参数合并，并展开 `{task}`；没有任务文本时告警而不是静默发字面量 | 是 |
| `filterArguments` | 只保留目标工具 `inputSchema` 声明过的键，其余记进 `dropped`——这就是阻止声明性约束被当入参发出的那一层（D2） | 是 |
| `buildAllowlist` | 从计划里取出 `mcp__server__tool` 形态的名字、去重、排序；宿主自带工具与 skill／cli 通道一律丢弃 | 是 |
| `buildLedgerRecord` | 构造字段名与线上 Manifest 逐字段一致的记录，`ts` 精确到微秒，`hash` 排除 `ts` 与自身 | 是¹ |
| `checkDecoupled` | 跑四项检查，合起来证明「挂载后零回源」，顺序固定，可以直接当证据张贴 | 否 |

¹ 对契约用例用到的每一种输入都是纯的：用例一律注入 `manifestId` 与 `bundleId`。两者都不给时，实现会用 80 位随机段生成 ULID，那条路径不可复现——需要逐字节比对记录时，请显式注入这两个 id。

### 5.2 三个适配器助手

它们不属于 CEP 契约。放进 SDK 的唯一理由是三个适配器各写了一遍、并且各写错过一次：

| 助手 | 它替你做了什么 | 它防的是什么 bug |
| --- | --- | --- |
| `isToolAllowed(plan, name)` | 基于 `MountPlan.allowedTools` 的白名单闸门，全名 `mcp__server__tool` 与裸名 `tool` 都认，默认拒绝，`deniedTools` 优先 | 全名／裸名不对称——AgentScope 的 `get_tool` 要裸名，而 `list_tools` 返全名 |
| `toolArgumentView(plan, name)` | 把已合并的 `toolArguments` 条目包成 `mergeToolArguments` 要的 `{name, argument_defaults}`，两种名字都认 | 默认参数静默没生效，而服务端只回「参数不合法」 |
| `extractToolResultText(value)` | 从字符串、块数组、嵌套的 `{content}`／`{output}`／`{text}` 对象里取出文本；确实没有内容时返回 `''` | 把块数组当字符串读，拿到长度 0，而数据就在里面 |

闸门的拒绝会带一条 `reason`，写清「该找谁、改什么」，而不只是「不允许」。只说「不允许」的报错会把宿主侧的人赶去改适配器，而正确处置是让 CEP 在 Profile 里声明这项能力并重新下发。

### 5.3 不能绕过的错误模型

宿主本来就有一套自己的错误类，所以适配器里对 SDK 错误做 `instanceof` 判定会失败——而失败并不对称：本该阻断的 403 被当成网络抖动放过去，模型继续用错口径作答，而且什么都没记下来。因此契约按**形态**而不是原型链判定错误（`API.md` §1.4）：

| 字段 | 含义 | 你怎么用 |
| --- | --- | --- |
| `code` | 取自 `ERROR_CODES`（如 `cep_api_error`、`cep_unavailable`、`mount_config_error`） | 打日志与指标标签 |
| `status` | 关联的 HTTP 状态码，不适用时 `null` | 4xx 是 CEP 给了结论；5xx 是 CEP 不可达 |
| `allowContinue` | `false` 表示必须停；`true` 表示本轮可继续 | 决定 Fail-Closed 还是 failOpen 的唯一字段 |

请读 `allowContinue`，不要从类名推断。`shouldFailClosed(err)` 与 `classifyCepError(err)` 实现的正是契约规定的判定顺序，并且对另一个实现抛出的错误同样有效。

有两类错误永远不降级：`MountConfigError`（Profile 与本运行时的约定对不上——猜一个值会得到一个能启动但取错数据的运行时）与 `ProfileSchemaError`（schema 版本不认识——不要猜字段含义）。可用性类的问题相反：CEP 不可达但本地有合法缓存，那是正常的降级状态，`fetchProfile` 已经处理好了。

### 5.4 通道执行器

Profile 不只说明「有什么」，还说明「怎么连」。总得有人真的把子进程拉起来、讲 MCP 协议，而这件事与宿主无关，所以它在 SDK 里，不在每个适配器里：

| 导出 | 为什么在这里 |
| --- | --- |
| `createMcpChannel` | 走 stdio 或 HTTP 讲 MCP：握手、`tools/list`、`tools/call`、证据文本解析、连接复用 |
| `createCliChannel` | 展开命令模板并执行，返回形状与 MCP 通道一致 |
| `loadSkillBodies` | 读 `SKILL.md` 并去掉 frontmatter（D1 的 IO 半边；计划函数本身不能读盘） |
| `canonicalJson` / `contentDigest` | 两个实现唯一允许使用的摘要算法——在适配器里自己再推一遍，就是摘要漂移的开始 |

用了它们的适配器不必重写传输层，第四个宿主第一天就继承 MCP 支持。

## 6. 仓库地图

| 路径 | 行数 | 里面是什么 |
| --- | --- | --- |
| `sdk/spec/API.md` | 695 | 契约本体：约定、MountPlan 字段、七个函数、三个助手、用例语义、适配器清单 |
| `sdk/spec/DECISIONS.md` | 192 | 七条裁决，每条都先列两个实现的行为、再给依据与影响 |
| `sdk/spec/DECOMPOSITION.md` | 256 | 核心是怎么切成模块的，每个边界为什么在那里 |
| `sdk/spec/REFACTOR-PLAN.md` | 391 | 把两个宿主搬到 SDK 上的改造，逐个文件 |
| `sdk/spec/mount-plan.schema.json` | — | `MountPlan` 唯一的结构真相 |
| `sdk/spec/cases/*.json` | 10 个文件 | 10 组、120 条用例 |
| `sdk/cep-sdk-ts/` | 4947 | 适配器只该 import `index.js` 这一个入口 |
| `sdk/cep-sdk-py/cep_sdk_py/` | 4965 | 同一套接口，snake_case 命名 |

用例分组与条数：`prompt-assembly` 15、`channel-dispatch` 23、`server-aggregation` 9、`argument-merge` 10、`argument-filter` 10、`strip-declarative` 3、`allowlist` 7、`ledger-record` 12、`profile-validation` 5、`shared-helpers` 26。

## 7. 验证

四个 make 目标。在信任任何一个适配器（包括你自己写的那个）之前先跑它们：

| 目标 | 它跑什么 | 实测结果 |
| --- | --- | --- |
| `make sdk-verify` | 160 条契约用例 + 80 条 IO 测试（Node） | 160 通过 / 80 tests，80 pass，0 fail |
| `make sdk-py-verify` | 160 条契约用例 + 119 条 pytest + 差分五段 | 160 通过 / 119 通过 / 五段全等 |
| `make sdk-cases` | 只跑契约用例，两侧都跑，用例数下限 120 | 低于 120 直接失败 |
| `make sdk-diff` | 差分测试（A/B/C/D） | 42 / 240 / 5 / 468 全部逐字节相同 |

用例数下限（`SDK_MIN_CASES ?= 120`、`SDK_MIN_TESTS ?= 65`）不是形式主义：一套测试最常见的坏法不是变红，而是**悄悄读不到输入**，然后在 0 条用例上报告 0 个失败。用例数异常低的「绿」会让这个目标直接失败。

`make sdk-diff` 需要 `PATH` 里有 Node 20+（或设 `CEP_NODE`），因为它要调 TS 侧；Python 侧的用例与测试不需要。

调试适配器时想只跑某一组，直接调 harness 而不走 make 目标——两侧认同一个 `--group` 开关：

```bash
cd sdk/ts && node scripts/run-cases.mjs --group shared-helpers     # 26 条，只跑这一组
cd sdk/py && python scripts/run_cases.py --group shared-helpers
```

用例红了，harness 会打印用例 id、输入，以及与 `expect` 的差异。注意比对是**子集**语义：`expect` 里出现哪些键就比哪些——这让每条用例只锁它要证明的那部分；也正因如此，空 `expect` 会被直接拒绝（`API.md` §1.6）：空子集匹配一切，一条空 `expect` 是一条永远不会失败的测试。

## 8. SDK 没有买到的东西

接第四个宿主是 **450~600 行非注释**，不是 200 行。`API.md` §5 最初写的「100~200 行」是个错误的预期。按 AgentScope 适配器（557 行非注释）拆开看：

| 部分 | 行数 | 能否共享 |
| --- | --- | --- |
| MCP 配置翻译 | 126 | 否——每个宿主的配置形状不同 |
| 编排（mount／agent／invoke／record／selfcheck） | 139 | 否 |
| 取 Profile 并挂载 | 60 | 部分 |
| 账本 | 53 | 部分 |
| 入参中间件 | 47 | 部分（取决于宿主有无中间件机制） |
| 消息结构遍历 + 证据提取 | 30 | `source_uri` 提取仍在宿主侧 |
| 路径、门面、错误 | 102 | 否 |

浮动取决于两件事：宿主有没有现成的权限上下文（有则省约 50 行）、有没有「工具即函数」的执行形态（有则省约 40 行）。三个宿主里 AgentScope 最贵，因为它没有「只接工具」的运行时形态——你得自己造 agent——而且它的 schema 校验发生在中间件**之前**。

改造后的宿主规模，非注释行，三个宿主同一口径。数字出处：这些是改造完成后记录的数值（项目计划与 `runtime/agentscope/README.md`）。`runtime/`（2218）与 `runtime/agentscope/`（557）用「非空、非注释、不含测试」的口径可以精确复现；`runtime/claude/` 正在被并行修改，那个数会继续变：

| 宿主 | 行数 | 说明 |
| --- | --- | --- |
| `runtime/`（DSH） | 2218 | 含场景解析、CEP 客户端、能力层等宿主内建件 |
| `runtime/claude/` | 989 | 含一份 SDK 现已取代的本地 Profile 客户端 |
| `runtime/agentscope/` | 557 | 不含 85 行测试替身 scripted model |

三块助手下沉进 SDK 之后，行数只降了一点：AgentScope 592 → 557，DSH 2221 → 2218，Claude 1006 → 989。这是诚实的实测，也正是要点：**SDK 的价值不是它删掉的行数，是它删掉的分歧。** 它删掉的是第二、第三、第四次把块数组、裸名和默认参数写错的机会。

已知缺口，记在 `DECISIONS.md` 里而不是藏起来：

| 缺口 | 今天的影响 |
| --- | --- |
| `cliTools[].argsTemplate` 只接字符串形态 | 本仓库无影响：没有 Provider 走 cli 通道 |
| 场景解析（`intent_rules`）仍在 DSH 适配器里 | `runtime/src/scene-resolver.js` 仍有一处真实 Profile 字段读取；安排在后续轮次下沉 |
| `pathRoots: {}` 会抛错，而不是表示「不做锚定」 | 要么整个不传 `pathRoots`，要么把 Profile 用到的每个口令都映射上；见接入指南 §2 |
| AgentScope 的 `enable_tools` 不阻止 `get_tool` | 适配器只注册白名单内的工具，并在直调入口再判一次；该适配器内有记录 |

## 9. 下一步读什么

| 如果你要…… | 读 |
| --- | --- |
| 从头到尾接一个宿主 | [ADAPTER_GUIDE.zh-CN.md](ADAPTER_GUIDE.zh-CN.md)——七步、一张验收清单、以及真踩过的坑 |
| 判断是契约错了还是你的行为错了 | `sdk/spec/API.md` §3 的对应函数，以及 `sdk/spec/cases/*.json` 里那条 input/expect |
| 搞清某条规则为什么存在 | `sdk/spec/DECISIONS.md`——每条裁决都先列两个实现的行为，你能分清这是 bug 还是设计取向 |
| 查一个字段的含义 | `sdk/spec/mount-plan.schema.json`——唯一的结构真相 |
| 看改造是怎么走到这个形状的 | `sdk/spec/REFACTOR-PLAN.md`（逐文件）与 `sdk/spec/DECOMPOSITION.md`（为什么边界在那里） |

读源码时你会遇到两个约定，都是刻意的：

- 注释与错误信息用中文（全角标点），标识符用英文。契约里的错误文案本身是契约的一部分，所以在用例里逐字引用。
- SDK 源码里不用模板字符串、不用反引号。这让源码可被 grep，也让错误文案不会因为值里带引号而出现插值意外。
