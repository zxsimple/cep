# SDK 契约裁决记录

契约用例（`cases/`）只锁「给定输入算出什么输出」。但有两个 Runtime 在实现同一件事时给出了**不同的结果**，这类分歧无法靠用例自动裁决——必须先判定「哪个是对的」，再写进契约。

本文件记录每一处裁决、依据、以及它对现有实现的影响。

> 判据优先级：文档声明的语义 > 安全 > 正确性 > 现有实现。现有实现只有在它符合前三者时才作为依据。

---

## D1 Skill 通道正文：必须注入 systemPrompt

| | DSH | Claude |
| --- | --- | --- |
| 现状 | `injectSkills` 读 SKILL.md 正文，注入稳定段 | `system-prompt.js` 全文无 skill，正文从不进 prompt |

**裁决：以 DSH 为准，Skill 正文必须注入。**

依据：`channel=skill` 的全部价值就是那一段方法论正文。不注入等于「告诉运行时有个技能，但不给它内容」——工具清单里列了 `cep-timeliness-analysis`，模型却看不到它讲什么。这不是两种设计取向，是 Claude 侧的缺失。

对现有实现的影响：Claude 侧需补上注入逻辑，`prompt-mount` 相关用例会新增断言。

**实现要点**：`buildMountPlan` 是纯函数，不读文件，因此 `MountPlan.skills[]` 只带 `{name, path, providerKey}`。读正文由 SDK 的辅助函数 `loadSkillBodies(plan)` 完成（有 IO，不进纯函数用例），两个适配器都调它。这样注入行为由 SDK 统一，而不是各写一遍。

---

## D2 constraints 三分类：必须按 inputSchema 过滤

| | DSH | Claude |
| --- | --- | --- |
| 现状 | `selectArguments` 按 `inputSchema.properties` 过滤，丢弃 `measures[]`/`require_source_uri`/`valid_from` 并记 `dropped` | 无过滤层，反而在 prompt 里把 `valid_from` 当「调用时原样带上」念给模型 |

**裁决：以 DSH 为准，必须过滤。**

依据：MCP 的 `inputSchema` 是 `additionalProperties:false`，把声明性约束当参数发过去会被服务端判非法。Claude 侧现在的做法会让每一次工具调用失败——这是缺陷，不是取向。

对现有实现的影响：Claude 侧需补过滤层。这也是第三方开发者实测卡住的第 4 个坑（见 `ARCHITECTURE.md` 的契约缺口一节），SDK 替他解决掉。

**实现要点**：`filterArguments(inputSchema, constraints)` 是纯函数，三类键的处理写进 `cases/argument-filter.json`。

---

## D3 stdio env：只下发最小集，不继承宿主环境

| | DSH | Claude |
| --- | --- | --- |
| 现状 | `{ ...process.env, ...extraEnv, ...overrideEnv }` —— 把宿主全部环境变量传给 MCP 子进程 | 只给 `PATH` / `HOME` / `channel_config.env` / `providerEnv` |

**裁决：以 Claude 为准，只下发最小集。**

依据：`{ ...process.env }` 会把宿主的 `ANTHROPIC_API_KEY`、云厂商凭据、内部 token 一并交给一个第三方 MCP 服务端进程。**这是凭据泄露，不是设计差异。** 它符合「凭据不下发 Provider」这条既有安全承诺的反面。

对现有实现的影响：DSH 侧行为变化（安全性提升）。需在改造记录中标注为「修复泄露」，不是「行为退化」。

**实现要点**：`env` 由 `channel_config.env`（只取字符串值）+ `options.providerEnv` 合并。`PATH`/`HOME` 是否补由适配器决定（它知道宿主环境），SDK 不替它猜。

---

## D4 args 路径锚定：只锚定像路径的参数

| | DSH | Claude |
| --- | --- | --- |
| 现状 | `isAbsolute(item) ? item : join(root, item)` —— **所有**非绝对路径参数都拼到根 | 只锚定「像路径的」参数（含分隔符或以扩展名结尾） |

**裁决：以 Claude 为准。**

依据：DSH 的写法会把 `--port` 拼成 `/repo/--port`、把 `8010` 拼成 `/repo/8010`。这是真 bug——任何带开关参数的 MCP server 都会被拼坏，且错误信息指向一个不存在的路径，很难查。

对现有实现的影响：DSH 侧行为变化（修复 bug）。

**实现要点**：判定只看形态——非 `-` 开头、非 URL、非 `/`、`~`、Windows 盘符开头，且（含分隔符 或 以 `xxx.ext` 结尾）。扩展名部分要排除版本号（`0.3.337` 不能被当路径）。

---

## D5 root_hint 参与端点签名

| | 现状（两端一致） | 契约 |
| --- | --- | --- |
| 行为 | 端点指纹**排除** `root_hint` | 指纹**包含** `root_hint` |

**裁决：改，让 root_hint 参与签名。**

依据：同一段相对路径（`mcp-server/src/server.js`）在两个不同的 `root_hint` 下指向两个不同的文件。若指纹排除它，这两个端点会被判为「同一个」而合并成一个 MCP server 条目——工具被路由到错的脚本，且**没有任何报错**。

这是「静默错」，比多起一个进程糟得多。契约选择「宁可多起一个进程，也不静默合并」。

对现有实现的影响：两端行为都变。撞名时按端点指纹字典序追加 `__<fp8>` 后缀，不依赖遍历顺序（保证确定性）。

---

## D6 账本 ts 精度：微秒

| | DSH | Claude |
| --- | --- | --- |
| 现状 | 微秒 | 秒 |

**裁决：以 DSH 为准，微秒。**

依据：账本是审计凭证，「同一秒内两次组装」如果时间戳相同，按时间排序就失去了确定性。且两端写出的账本要能被同一个 reader 读，精度不一致会让跨运行时比对失准。

对现有实现的影响：Claude 侧精度提升。

---

## D7 systemPrompt 形态：同时提供分段与整段

| | DSH | Claude |
| --- | --- | --- |
| 消费方式 | `ctx.systemPrompt.section({name, order, text})` 逐段注册 | `options.systemPrompt` 收一整段字符串 |

**裁决：两者都要，`MountPlan` 同时携带。**

依据：这不是谁对谁错，是宿主能力差异。DSH 支持分段（可复用前缀缓存、可单独替换某段），Claude 只收整段。契约要同时满足，否则 SDK 会强行把 DSH 降级成「只能收整段」。

**实现要点**：
- `MountPlan.stableSections[]`：保留分段结构 `{section, content, source}`，给支持分段注册的宿主
- `MountPlan.systemPrompt`：拼好的全文，给只收整段的宿主

两者由同一份数据生成，拼合规则写在 `cases/prompt-assembly.json`，保证不会漂移。

---

## S2 前置验证结果（2026-12-14 实测，AgentScope 2.0.13）

三项已验证、一项待补，逐条给实测结论。

### 一、官方文档与真实安装的接口不一致（重要）

文档站（Stable v1.0）写的是 `agentscope.mcp.StdIOStatefulClient` / `HttpStatefulClient` / `HttpStatelessClient`，PyPI 上的 **2.0.13 里没有这些类**，`import` 直接失败。

真实的导出只有三个：`MCPClient`、`StdioMCPConfig`、`HttpMCPConfig`。全部是 pydantic 模型。

    StdioMCPConfig(type='stdio_mcp', command, args, env, cwd, encoding_error_handler)
    MCPClient(name='...', is_stateful=True, mcp_config=<config>)

`MCPClient` 的字段是 `name` / `is_stateful` / `mcp_config`，不是 `configs`。传错会得到三条 pydantic 校验错误。

**教训**：S2 计划里写「文档核实过，可行」是必要的但不够。真实 API 与文档差了一整代，说明这类第三方框架必须起真环境验证，不能读文档就动手。

### 二、握手成功，且工具命名与我们完全一致

真起 `mcp-server` 让 AgentScope 连，`notifications/initialized` 握手完成，`list_tools()` 返回三个工具，名字是：

    mcp__metric_platform__query_metric
    mcp__metric_platform__query_ontology
    mcp__metric_platform__search_kb

**这正好是 `MountPlan.allowedTools` 的命名约定**。换言之 AgentScope 侧的白名单可以直接用我们算出来的那份，不需要再翻译一次。这是第三个宿主上「中间表示确实中立」的第一个正面证据。

### 三、工具调用与结果形态

`client.get_tool()` 要传**不带前缀的裸名**（`query_metric`），与 `list_tools()` 返回的带前缀名不一致——这个不对称是个坑，Python 适配器里必须注意。

调用返回 `ToolChunk`，字段 `content` / `state` / `is_last` / `metadata` / `id`。`content` 是**列表**，每项形如 `type='text' text='...'`。

**证实了此前那个坑**：只按字符串取 `content` 会得到 0 长度。上次在 Claude SDK 上踩过一次（`tool_result` 显示长度=0 但数据在），Python 侧形态相同。取文本必须遍历列表、只取 `type=='text'` 项的 `text`。

### 四、尚未验证

| 项 | 状态 |
| --- | --- |
| Skill 正文注入到 system prompt | AgentScope 是 prompt formatter 模型，注入点与 DSH/Claude 都不同，待适配时验证 |
| 账本微秒精度 | Python `datetime` 支持微秒，但格式化时要与 TS 的「零毫秒不写小数」规则一致，待差分测试 |
| 协议版本协商 | 已握手成功，未打印协商到的版本号，待补 |

---

## 实施中发现的偏离与缺口（S1 改造期间记录）

### 偏离 1：场景解析暂留适配器

DSH 适配器改造后，`runtime/src` 里仍有一处真实的 Profile 字段读取：`scene-resolver.js:206` 的 `profile.intent_rules`（收敛在 `rulesOfProfile()` 一个函数里）。

**为什么接受**：场景解析不在 SDK 范围（`REFACTOR-PLAN.md` §1.3 明确「不动」），而 `turn-profile-memory` 的三条断言要求「按意图规则切场景 / 零命中沿用上一轮 / 切换后零命中沿用新场景」。删掉规则来源就是削弱断言。

**后续**：场景解析应在下一轮下沉到 SDK，届时该处归零。这不是妥协的终点，只是顺序。

（同文件另有 3 处 `intent_rules` 是账本 `resolved_by` 的取值 `'intent_rules'` 与注释，不是字段读取。）

### 缺口 1：cliTools[].argsTemplate 只支持字符串形态

SDK 的接入计划里，`cliTools[].argsTemplate` 当前只接字符串。Profile 若用数组形态声明命令模板，会被降级成空模板。

**当前无实际影响**：仓库里没有 cli 通道的 Provider（metric / ontology / rag 是 mcp，openviking 是 skill）。

**将来要放开**：出现 cli Provider 且用数组模板时，需要 SDK 侧同时放开类型与展开逻辑，并补契约用例。

### 缺口 2：runtime-verify 依赖本机 profile 安装

`make runtime-verify` 会先跑 `runtime-dump`，它要求 `.cep-runtime/` 里已存在 `cep-runtime` profile（需先 `make runtime-install`）。CI 与干净环境下这一步会失败，与代码改动无关。

**影响**：`make runtime-test`（113 条）已覆盖逻辑，`runtime-verify` 只多一层装配断言。CI 里本来就跳过 `runtime-check` / `runtime-smoke`，同属需要本机 DSH 的类别。

---

## 实施中发现的契约不准（S3 文档核对时补，2026-12-14）

写开发者文档时逐条比对文档与实际行为，发现三处不准。记在这里，因为它们都会让读者做出错误判断。

### 一、sdk-ts 不是 TypeScript

本仓库与计划文档里多次写「TypeScript 核心」。实测：`sdk/ts/src` 下是 14 个 `.js` 文件（ESM），没有 `tsconfig.json`，没有编译步骤。

目录名里的 `ts` 指的是「TS 那一侧」（与 `sdk/cep-sdk-py` 相对），不是语言。准确说法是 **plain ESM JavaScript，零运行时依赖，无构建步骤**。

真正用 TypeScript 的是 `client/`（`types.generated.ts`、`tsc --noEmit`）。两者别混。

**为什么这条值得记**：说「用 TypeScript 写」会让读者以为需要 `pnpm build` 才能用 SDK。实际是 `import` 直接用。这类错误在文档里比在代码里更贵——它挡住的是第一次接入。

### 二、`buildLedgerRecord` 只在注入 id 时是纯函数

见 API.md §1.1 的补充表。缺省路径会生成含 80 位随机段的 ULID，两个实现取法不同，跨语言比对会不一致。

**约定**：调用方必须自己给 `manifestId` 与 `bundleId`。账本要能幂等重传，随机 id 会让重传变成新增。

### 三、`pathRoots` 传空对象与「不做锚定」不是一回事

传 `{}` 会抛 `MountConfigError`（`root_hint` 找不到对应的根），而不是「不锚定、原样保留」。要「不锚定」的正确做法是**不传这个键**（`opts` 里没有 `pathRoots`）。

新写适配器最容易在这里踩一次：以为传空对象等于关闭锚定，结果启动就抛错，而错误信息说的是「root_hint 找不到」，看起来像 Profile 的问题。

同理：不传 `pathRoots` 时 skills 的相对路径仍可能读到（按 cwd 解析），所以「能读到」不代表「路径配置对了」——只有 cwd 恰好是代码根时才碰巧可用。
