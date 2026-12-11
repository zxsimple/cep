# 两个现有 Runtime 的可下沉性拆解（CEP SDK 前置分析）

> 本文只做分析，不改代码。所有行数来自 `wc -l` 实测（2026-12-11），
> 所有结论来自逐文件通读，不按文件名推断。
>
> 基线（不得破坏）：`make validate` 14 / `make test` 268 / `make runtime-test` 113 /
> `make claude-test` 38，合计 419 条。两个 Runtime 的用例数守卫分别在
> `runtime/scripts/run-tests.mjs`（CEP_MIN_TESTS，缺省 113）与
> `runtime-claude/scripts/run-tests.mjs`（CEP_CLAUDE_MIN_TESTS，缺省 38）。

## 0. 结论摘要

| 项 | 结论 |
| --- | --- |
| 分类（16 个指定文件） | CORE 11 个 / MIXED 4 个 / ADAPTER 0 个 |
| 说明 | 现存两个 Runtime 都**没有**一个「纯接线」的适配器文件：接线被摊在 `runtime/src/index.js`（Cordis 插件体）与 `runtime-claude/src/runtime.js` + `mcp-mount.js` 的权限段里。另读到未在清单内的 `runtime-claude/src/index.js`（86 行），它是 re-export 门面，不是接线 |
| 总行数 | `runtime/src` 6410 + `runtime-claude/src` 2736 = **9146**（与 docs/09 §11.1 的估算逐字一致） |
| 可下沉行数 | **7276 / 9146 = 79.6%** |
| 语义分歧 | 13 行对照里 **10 行是同输入不同输出**（归并为 6 个必裁决点 D1~D6，见第二节），3 行是形态差异 |
| 最该优先下沉 | ① ProfileClient + JSON 传输 ② constraints 三分类与入参过滤 ③ MountPlanner（端点聚合与命名） |

一句话：**docs/09 §11 的「约 70%」偏保守，实测接近 80%；但「适配器压到 300 / 200 行以内」在这两个宿主上做不到，现实下限是各自 900 行左右。** 理由见第四节。

## 一、逐文件分类表

分类口径：CORE = 不 import 任何宿主 API、不触碰 DSH 的 `ctx`、不触碰 Claude SDK 的 `query()`
/ `options`；ADAPTER = 只做宿主接线、换宿主就整份作废；MIXED = 两种逻辑在同一文件里交织。

| 文件 | 行数 | 分类 | 理由（具体到函数/行为） |
| --- | --- | --- | --- |
| `runtime/src/index.js` | 1395 | MIXED | 可下沉 ≈500 行：`renderTurnContextText`（1186-1240，轮次文本模板）、`formatFragments`/`renderFragment`/`fragmentSource`/`fragmentBody`/`pickString`（1087-1174，片段→文本）、`extractTaskText`/`isUserAuthored`/`messageText`（1269-1311，任务原文提取）、`normalizeConfig`（564-642，配置归一）、`normalizeConstraints`（1028）、`toolsForTurn`（1070）、`registerStableSections`（763-783，只做字段校验）、`mountProfile`（510-529，降级裁决策略）、`warnStaleOnce`（544-554）。留适配器 ≈895 行：`apply()` 本体（176-493，`ctx.on('agent/pre-step')`、`ctx.systemPrompt.section`、`ctx.tools.register`、`ctx.effect`）、`createLogger`（658-708，stderr 双通道）、`loadCreateUserMessage`/`createUserMessageFallback`/`deepFreeze`（1350-1395，`@deepseek-ai/dsh-llm` 动态加载）、`wasInjected`/`markInjected`（1319-1339，按 turn 去重）、`registerCepTools` 的注册段（822-908 中约 47 行）、`buildToolDefinition` 的 definition 外壳（936-943，ToolDefinition 形状） |
| `runtime/src/profile-client.js` | 600 | CORE | 只有 `resolveCepHome`（127-137）与磁盘缓存根推导带一点目录约定（约 11 行），其余 `assertProfile`（214-282）、`fetchProfile` 的 ETag/304/offline_cache 三分支（491-587）、`readCached`、`stalenessOf`（463-474）、`readDiskCache`/`writeDiskCache` 全部与宿主无关 |
| `runtime/src/provider-client.js` | 586 | CORE | `providerIdFor`（105-136）、`resolveChannelName`（149-170）、`channelConfigFor`（191-209）、`read` 里的通道分派与 `argumentDefaults`/`{task}` 合并（358-450）、通道实例缓存 `channelFor`（291-329）都不碰宿主 API。注意它是「CEP 平台相关、宿主无关」：归 CORE |
| `runtime/src/channels/mcp.js` | 1186 | CORE | 自带最小 MCP 客户端（`openStdioConnection` 447、`openHttpConnection` 753）、模块级注册表与引用计数（`REGISTRY` 901、`acquire` 973、`shutdownAll` 1137）、`parseEvidenceText`/`toInternalResult`（283/367）、`selectArguments`（415-442）。全文件零宿主引用。**但它是「宿主不自带 MCP 时」才需要的一坨**：Claude 侧完全用不到（见第三节） |
| `runtime/src/channels/cli.js` | 477 | CORE | `expandTemplate`（137-170，占位符展开）、`expandArgsTemplate`（184-198）、`toInternalResult`（212-244）、`runCommand`（412-468，spawn+超时 SIGKILL）。无宿主引用 |
| `runtime/src/channels/skill.js` | 332 | CORE | `stripFrontmatter`（120-130）、`readSkillBody`（139-154）、`inject`/`invoke` 的语义边界（213-254）、`injectSkills`（277-331）。无宿主引用 |
| `runtime/src/scene-resolver.js` | 330 | CORE | `normalizeIntentRules`（89-129）、`matchIntent`（144-170，子串匹配 + 四段排序键）、`resolve` 的「命中/记忆/配置」三档（246-292）。会话键是任意 object，不依赖 agent 类型 |
| `runtime/src/capability.js` | 314 | CORE | `ensureToken`（204-287）的 scope 归一、过期前 60 秒主动刷新、刷新失败沿用旧票的降级。CEP 平台逻辑，与宿主无关 |
| `runtime/src/manifest-ledger.js` | 599 | CORE | `buildManifestRecord`（252-347）、`contentDigest`/`canonicalJson`（180-211）、`postManifestBatch`（358-378）、`flushOnce` 的幂等与 3 次重试（491-550）。仅 `resolveCepHome` 的落盘根需参数化 |
| `runtime/src/cep-client.js` | 591 | CORE | `createJsonTransport`（302-436，含「不可达 vs 业务错误」三段式分流）、`CepApiError` 十二码处置表（52-65）、`camelizeTopLevel`（203）。这是四条直连端点的唯一网络出口 |
| `runtime-claude/src/runtime.js` | 775 | MIXED | 可下沉 ≈250 行：`summarizeMessage`/`extractToolResultText`/`inlineJson`（196-317，SDK 消息→摘要，但语义是「消息模型无关的摘要口径」）、`classifyTurnFailure`（115-173，环境不足 vs 运行错误）、`checkDecoupled`（669-722，解耦自检三条断言）、`describeRemedy`（759-766）。留适配器 ≈525 行：`createClaudeRuntime` 的 `mount`/`runTurn`（340-654，`query()`、`AbortController`、`queryOptions` 的 `mcpServers`/`tools`/`allowedTools`/`permissionMode`/`settingSources`）、`describeMount`、`RuntimeError` 等 |
| `runtime-claude/src/mcp-mount.js` | 721 | MIXED | 可下沉 ≈400 行：`canonicalJson`/`shortFingerprint`/`endpointSignature`（97-169，端点指纹）、`resolveProviderKey`（182-200）、`buildMountPlan` 的分组与命名（349-524）、`findMissingAssets`（644-665）、`toServerConfig` 的中性部分（236-327，含 root_hint 锚定与 env 白名单口径）。留适配器 ≈321 行：`DEFAULT_DENIED_TOOLS`（64-81）、`buildPermissionOptions`/`canUseTool`（683-721）、`sanitizeServerName`（136-141，为 `mcp__server__tool` 服务）、`MountConfigError` 的宿主侧措辞 |
| `runtime-claude/src/profile-client.js` | 577 | CORE | 与 DSH 版同构：`assertProfile`（149-223）、`stalenessOf`（388-399）、`fetchProfile`（455-564）。差异只有 `requestLog`（286-295）与自带的一份 `CepUnavailableError`/`CepApiError` 类 |
| `runtime-claude/src/system-prompt.js` | 135 | CORE | `buildSystemPrompt`（32-53，稳定段→`## 段名` 正文）、`buildToolPolicySection`（71-117，工具+口径常量段）、`composeSystemPrompt`（129-135）。纯函数 |
| `runtime-claude/src/manifest-ledger.js` | 299 | CORE | `buildManifestRecord`（126-242）、`contentDigest`（84-91）、`append`（279-291）。**缺 flush/postManifestBatch**，回传能力只在 DSH 那份里有（见第二节「账本字段与摘要」行） |
| `runtime-claude/src/paths.js` | 143 | MIXED | 可下沉 ≈100 行：`isoWithOffset`（60-64）、`describeDuration`（71-80）、`resolveChannelPath`（126-143）与 `ROOT_HINTS` 的口径（44-49，去掉指向本仓库代码根的硬编码值）。留适配器 ≈43 行：`resolveClaudeHome`（96-111，`CEP_CLAUDE_HOME`/`claude-runtime` 子目录约定）、`RUNTIME_ROOT`/`CODE_ROOT` 常量（31-34） |
| （清单外）`runtime-claude/src/index.js` | 86 | ADAPTER | 只有 export 语句组成的公共门面（28-86）。它随适配器一起重写，不含逻辑 |
| **合计** | **9146** | | CORE 6026 / MIXED 3034（其中可下沉 1250）/ 纯适配器 86 |

任务描述里写的 `runtime-claude/src/runtime.js` 707 行与实测不符：`wc -l` 为 775 行。
`runtime/src` 6410 与 `runtime-claude/src` 2736 的目录合计与 docs/09 §11.1 的 9146 一致，
说明那一节的规模估算用的是同一套实测口径。

## 二、两端的等价逻辑对照

位置写成「文件:行区间」。语义是否一致按「同一份 Profile 作为输入，是否得到同一结果」判。

| 行为 | DSH 实现位置 | Claude 实现位置 | 语义是否一致 | 差异点 |
| --- | --- | --- | --- | --- |
| Profile 缓存与 ETag | `profile-client.js:491-587`；内存 Map 343、磁盘 362-414、304 分支 550-571、`stalenessOf` 463-474 | `profile-client.js:455-564`；内存 287、磁盘 303-350、304 分支 507-528、`stalenessOf` 388-399 | **一致**（实现差异） | 缓存根不同：DSH 为 `<CEP_HOME>/profiles`，Claude 为 `<CEP_HOME>/claude-runtime/profiles`。Claude 多一个 `requestLog`（被 `checkDecoupled` 当作证据），DSH 没有。两边的 `CepApiError`/`CepUnavailableError` 是各自的类，跨包 `instanceof` 不成立 |
| 稳定段拼接顺序 | `index.js:763-783`：逐段 `ctx.systemPrompt.section({order:1000})`，正文原样、不加标题，空 `content` 跳过并告警；Skill 段用 1001 | `system-prompt.js:32-53`：自己拼 `## <section>\n<content>`，按 `\n\n` 连接，跳过空 content，无名段用 `unnamed` | **不一致** | 同一 Profile，模型看到的段边界与标题不同；顺序由谁决定也不同（DSH 交给注册表按 order 排，Claude 按数组顺序）。确定性口径因此不同：Claude 是字节级可复现，DSH 可复现性依赖宿主注册表 |
| Skill 通道正文是否进上下文 | `channels/skill.js:213-230` 读正文（剥 frontmatter），`index.js:1001-1021` 作为稳定段注入 | `mcp-mount.js:379-400`、`562-620` 只 `resolveChannelPath` + `existsSync` 校验，**正文从不读进 prompt**（`system-prompt.js` 全文无 skill） | **不一致** | 同一 Profile，DSH 的模型拿到 SKILL.md 方法论，Claude 的模型拿不到（只在 `describeMount` 里数了个数）。这是全篇最大的一处语义差 |
| MCP server 聚合与命名 | `channels/mcp.js:901` 模块级 `REGISTRY`、`973-1006` `acquire`；按 provider 建通道实例（`provider-client.js:291`），进程按 `descriptor.key` 复用；**没有 server 名概念**，工具名就是 Profile 的 `query_metric` | `mcp-mount.js:443-524` 按 `endpointSignature` 分组，组内字典序最小 `provider_id` 经 `sanitizeServerName` 当 server 名，撞名加 8 位端点指纹；工具名是 `mcp__<server>__<tool>` | 形态不同（进程数相同） | 同一份三 Provider 共用一个 mcp-server 的 Profile：两边都只起 1 个进程，但 DSH 记 3 份通道实例与 3 份引用计数，Claude 产出 1 个 server 条目 + `mergedProviderIds` 记账。模型看到的工具名两边不同 |
| argument_defaults 合并 | `provider-client.js:406-421`：`{...channelConfig.default_arguments, ...tools[].argument_defaults}`，Spec 优先 | **无**（`mcp-mount.js` 全文无 `argument_defaults`） | **不一致** | 同一 Profile，DSH 会替模型补上 `domain: logistics/sc` 等场景常量；Claude 不补，全靠模型从 prompt 里抄。Claude 侧若模型漏抄，`query_ontology` 直接缺参 |
| {task} 替换 | `provider-client.js:429-449`：只替 `argument_defaults` 的字符串值，缺任务文本时原样发出并记 warning | **无** | **不一致** | 同一 Profile 的 `{task}` 模板（如检索 query），DSH 替换成本轮任务原文，Claude 的字面量 `{task}` 会一路走到检索条件 |
| constraints → 目标工具入参 | `channels/mcp.js:415-442` `selectArguments`：按 `inputSchema.properties` 取交集，丢弃 `measures[]`/`require_source_uri`/`valid_from` 并记 `diagnostics.droppedArguments`，缺 `required` 才报错；`1040` 处调用 | **无过滤**：参数由模型给，经 SDK 直达 server。反而 `system-prompt.js:91-110` 把 `measure`/`definition_version`/`valid_from` 三键都当作「调用时原样带上」念给模型 | **不一致** | 同一实测 `tools[0]`：DSH 最终发出的 `tools/call.arguments` 只含 `{measure, definition_version, domain}` 一类的 schema 内字段；Claude 会在提示词里诱导模型把 `valid_from`（声明性约束）也发过去，`additionalProperties:false` 的 server 必判非法。这正是任务里说的第 4 个坑，且**只有 DSH 侧解决了它** |
| 白名单生成 | `index.js:264-277`：全局 `ctx.tools.register` 之后，`agent/created` 上 `agent.ctx.tools.restrict({allow})`；名单 = 已注册工具名 | `mcp-mount.js:683-721`：`tools: []`（全禁宿主工具）+ `disallowedTools`（16 项高危名）+ `allowedTools`（`mcp__…`）+ `canUseTool` 逐调用裁决 | 形态不同 | 语义强弱不同：Claude 四层是「默认拒绝 + 逐调用放行」，且 `canUseTool` 能看入参；DSH 的 `restrict` 只在 agent 创建那一刻施加，是「注册表限缩」，之后别的插件再注册的工具不受约束（`index.js:270-273` 的注释承认这个缺口） |
| 工具集怎么决定 | `index.js:834-838` 只认 `PURPOSE_BY_TOOL` 三个名字，表外跳过 + warning；`provider-client.js:105-136` `providerIdFor` 三级映射推不出就抛，抛了就跳过该工具 | `mcp-mount.js:364-460` 不设用途表，任何 `name` 都接；`182-200` `resolveProviderKey` 解析不到就造 `endpoint_<指纹>` 当 Provider 键 | **不一致** | 同一份含新工具名（如 `query_custom`）的 Profile：DSH 少一个工具（日志里一句 warning），Claude 多一个工具。跨运行时比对「工具集」时会直接对不上 |
| 账本字段与摘要 | `manifest-ledger.js:252-347` 构造、`358-378` `postManifestBatch`、`491-550` 幂等与 3 次重试、`close()` 兜底 flush；`ts` 精确到微秒（`nowIsoShanghai` 139-145）；ULID 带进程内单调状态（101-128）；`decisions` 由调用方给 `route/channel/degraded/resolution` | `manifest-ledger.js:126-242` 构造、`279-291` `append`；`ts` 只到秒（`isoWithOffset`）；ULID 用 `Math.random`（50-63）；`decisions` 里塞 `mount/turns/runtime/profile_source/profile_stale/ready`；**没有任何回传**（无 flush、无 retry、无 batch） | **不一致** | 同一次分析：字段集不同、`ts` 精度不同、`hash` 覆盖内容因此不同；更关键的是 Claude 的账本永远不进 CEP，`resolved_by` 恒为 `user_explicit`（`runtime.js:586` 硬编码），DSH 会如实记 `intent_rules`/`agent_default` |
| 回合段（turn_template + 场景解析） | `index.js:338-492` 的 `agent/pre-step`：每轮注入 `manifest_id`/场景/`turn_template.content`/工具约束摘要，过期告警也进文本；`scene-resolver.js:246-292` 按 `intent_rules` + 会话记忆切场景 | `runtime.js:340-425` 挂载一次，若 `runTurn` 的 prompt 就是全部输入；`turn_template`/`intent_rules` 从未被读（只在 `profile-client.js:54-55` 的必填字段表里出现）；prompt 是静态 `type:'custom'` | **不一致** | 同一 Profile：DSH 每轮都带场景名与口径提醒、第三轮追问不丢口径；Claude 只有一份静态前缀，`turn_template` 里的行为约束对模型不可见，`intent_rules` 完全不生效 |
| stdio 子进程环境变量 | `channels/mcp.js:189-195`：`{...process.env, ...config.env, ...overrideEnv}` + `CEP_BASE_URL` | `mcp-mount.js:311-326`：只给 `PATH`、`HOME`、`config.env`、`providerEnv`，宿主凭据明确不下发 | **不一致** | 同一 channel_config，DSH 把宿主进程的**全部**环境变量（含任何 `*_API_KEY`）交给 Provider 子进程，Claude 只给白名单四项。两者对「Provider 进程能看见什么」的承诺相反 |
| stdio args 的相对路径锚定 | `channels/mcp.js:232-235`：所有非绝对路径参数一律 `join(root, arg)` | `mcp-mount.js:209-226`：只锚定「含 `/` 或以 `.js/.mjs/.cjs/.sh` 结尾且不以 `-` 开头」的参数，其余原样 | **不一致** | 同一份 `args: ["mcp-server/src/server.js", "--port", "8080"]`：DSH 得到 `/repo/mcp-server/src/server.js`、`/repo/--port`、`/repo/8080`（两个开关被拼成路径，命令直接跑不起来）；Claude 只锚定第一个 |

### 必须裁决的分歧点（按影响排序，只报事实不下结论）

- **D1 Skill 正文**：一边进上下文、一边不进。SDK 若按 Claude 的口径归一，DSH 的
  `channels.test.mjs` 用例 8「skill 通道正文注入稳定段」会红，现场表现是模型不再按 SOP 办事。
- **D2 constraints 三分类**：一边按 `inputSchema` 过滤、一边把声明性约束（`valid_from`）写进
  提示词诱导模型发出去。这是「同一份 Profile 在两边取到不同数据或直接被判非法」的分歧，
  影响面覆盖所有 mcp 工具。
- **D3 argument_defaults 与 {task}**：一边有、一边没有。缺了它的那一端，必填参数无人补。
- **D4 stdio env**：一边下发全部环境变量、一边只给四项。这是安全边界的口径分歧，不是风格。
- **D5 stdio args 锚定**：一边会拼坏开关参数、一边不会。同一配置一边能跑一边跑不起来。
- **D6 账本回传**：一边本地落盘+批量回传+幂等重试、一边只落本地。同一轮分析在 CEP 侧
  只有 DSH 的账本存在。

## 三、真正的宿主差异（必须留在适配器里的）

### 3.1 工具从哪来：注册表 vs MCP 配置

DSH 的工具是**宿主注册表里的原生对象**（`ctx.tools.register` 一个 `ToolDefinition`，
`execute` 里自己经 `provider-client` 取数）。Claude 的工具**只能来自 MCP server**
（`options.mcpServers`，由 SDK 自己拉起进程），适配器无法交出一个「自己实现 execute 的工具」。

不可调和的后果：SDK 必须同时提供两种能力——「产出 MCP server 描述」（给 Claude 类宿主）
与「自带执行器的通道实现」（给 DSH 类宿主，`channels/mcp.js` 1186 行 + `cli.js` 477 行就是它）。
这也直接决定了下沉率是 80% 还是 61%（见第四节）。

### 3.2 权限模型：restrict 是「减法」，canUseTool 是「加法」

DSH：全局注册 → 每个 agent 在 `agent/created` 时 `restrict({allow})`，是「注册表限缩」。
它的裁决时刻是 **agent 创建时**，且局限在「本次已注册」的工具集合上；`index.js:270-273`
自己写明「白名单没生效不该让 agent 创建失败，但必须留痕」。宿主自带工具（Bash/Read/Write）
是 DSH 内核的另一批注册项，restrict 能否覆盖取决于注册顺序。

Claude：`tools: []` 把宿主自带工具**整体移除**，`disallowedTools` 再排一遍高危名，
`allowedTools` 只给 MCP 形态的名字，`canUseTool` 最后按**每次调用**裁决（能看入参）。

不可调和处：**裁决时机**（创建时 vs 每次调用）与**作用域**（agent 作用域 vs server 作用域）。
SDK 能统一的是「本场景允许哪些工具名」这份清单，统一不了「怎么让宿主拒绝其余工具」。

### 3.3 提示词：注册表分段 vs 一个字符串

DSH 有 `systemPrompt.section({name, order, text})`，多个插件各插各的段，顺序由注册表按
order 决定（本插件用 1000 / 1001）。Claude 的 `systemPrompt` 只有 `{type:'custom', prompt}`，
一个字符串，段标题要不要写、怎么写由运行时自己定（`system-prompt.js:47-50`）。

不可调和处：**稳定段「拼接顺序」这件事在 DSH 是宿主的职责，在 Claude 是 SDK 的职责**。
所以 SDK 的核心只能产出「有序的段列表 + 每段正文」，不能产出最终字符串——否则 DSH 侧会把
已经排好序的文本再塞进注册表，order 语义被架空（现有用例 399 断言 order 固定 1000）。

### 3.4 回合模型：pre-step waterfall vs 一次性 query

DSH 有 `agent/pre-step` 的 waterfall，插件可以每轮往 `decision.messages` 尾部追加一条
`source.kind = 'cep-context'`、`form = 'snapshot'` 的 user 消息（并 `structuredClone` + 深冻结）。
Claude 只有 `query({prompt, options})`：一次调用一个 prompt，轮内无法再插入一条快照消息，
只能靠静态 system prompt。

不可调和处：**`turn_template` 的投递点不存在于 Claude 侧**。SDK 只能渲染「本轮文本」，
投不投、投成什么消息形态归适配器。这也解释了为什么 Claude 侧根本没读 `turn_template`。

### 3.5 消息模型与失败分类

DSH 侧是 `decision.messages`（role + content blocks + source）；Claude 侧是 SDK 的
`system/assistant/user/result` 消息流，还有 `mcp_servers`、`apiKeySource`、`num_turns`。
`summarizeMessage`、`extractToolResultText`、`classifyTurnFailure`（环境不足 → 退出码 2）
全部绑死 Claude 的消息形状与凭据边界；`extractTaskText` 绑死 DSH 的 `source.kind === 'user'`。
两边的「任务原文从哪取」「这一轮算成功还是降级」没有公共表达。

### 3.6 生命周期与进程归属

DSH：插件 `apply()` 一次，`ctx.effect` 返回 async disposer，卸载时 `ledger.close()` →
`providerClient.close()` → `shutdownAllChannels()`。MCP 子进程**由 DSH 侧运行时自己 spawn**
（引用计数在 `channels/mcp.js` 的模块级 `REGISTRY`）。

Claude：每次 `query()` 起子进程，`AbortController` 收尾；MCP 子进程**由 SDK spawn**
（`settingSources: []` 保证不加载用户 `~/.claude` 与项目 `.claude`）。

不可调和处：同一份 Profile，MCP 进程的**归属方**不同，因此「关停时清理幽灵进程」的责任方不同。
SDK 只能声明「这些端点要接」，不能声明「谁来关」。

### 3.7 由此得出的 SDK 边界

    SDK 核心产出（宿主无关）
      · Profile（已校验、已缓存、可能 stale 并带告警）
      · 有序稳定段列表 [{name, text}] + 可选 skill 正文段
      · 挂载计划 {servers, toolBindings, toolArguments, skills, cli, debug, warnings}
      · 本轮文本（turn_template + 场景 + 工具约束摘要）
      · 每个工具的目标参数（已按 inputSchema 过滤、已合并 default、已替换 {task}）
      · 账本记录（含摘要）与回传器
    适配器负责（宿主专属）
      · 段怎么进提示词（注册表 or 字符串）
      · 工具怎么出现（原生 execute or mcpServers）
      · 白名单怎么落实（restrict or tools/allowedTools/canUseTool）
      · 本轮文本怎么投递（pre-step 消息 or prompt）
      · 资源怎么关（disposer or AbortController）
      · 失败怎么归类、退出码怎么给

## 四、下沉后的预估

### 4.1 比例

| 项 | 行数 |
| --- | --- |
| `runtime/src` 合计 | 6410 |
| `runtime-claude/src` 合计 | 2736 |
| 两端合计 | 9146 |
| 纯 CORE 文件（11 个） | 6026 |
| MIXED 文件里可下沉部分 | 1250 |
| **可下沉合计** | **7276** |
| **可下沉比例** | **79.6%** |
| 留在适配器 | 1870（20.4%） |

### 4.2 与 docs/09 §11.1「约 70%」的对账

- 那一节的算法是「纯宿主无关模块约 3000 行 + 混合模块里再下沉约 2300 行」。
  3000 那一档实际只数了 profile-client 两份、账本一份、`cep-client`、`capability`、
  `scene-resolver`、`skill`，**漏掉了 `channels/mcp.js` 1186 行、`cli.js` 477 行、
  `system-prompt.js` 135 行、`provider-client.js` 586 行**——这四份都是零宿主引用的。
- 补上之后是 7276 / 9146 = 79.6%，**比 70% 更接近事实**。所以 §11.1 的 70% 不是高估，是保守估。
- 但这个 80% **有一个前提**：SDK 必须自带通道执行器（MCP 客户端 + CLI 执行器）。
  若 SDK 只做「产出 mcpServers 配置」，把 `channels/mcp.js` 1186 与 `cli.js` 477 留给需要它们的
  适配器，则下沉率降为 (7276−1663)/9146 = **61.4%**，同时 DSH 适配器要多背 1663 行。
  §11.1 的 70% 落在这个区间的中间，两种设计都能「对上」，所以 70% 这个数字本身不构成验收依据；
  真正要定的是「SDK 要不要自带执行器」。

### 4.3 SDK 自身体积与各适配器预估

SDK 单份实现不是 7276 行：两端重复的 `profile-client`（600 + 577）与账本记录构造（约 299）
只需一份，去掉重复后

    SDK 预估 ≈ 6400 行（7276 − 577 − 299，含必要的接口注释）

    DSH 适配器   ≈ 900 行（index.js 剩余 895 左右：apply/pre-step/tools.register/restrict/logger/消息工厂）
    Claude 适配器 ≈ 950 行（runtime.js 剩余 525 + mcp-mount 权限段 321 + paths 适配段 43 + 门面 86）

**对 §11.2 验收判据的直接结论**：「各自核心逻辑降到 300 行以内」「第三个宿主的适配器不超过
200 行」在这两个宿主上做不到，现实下限是各自 900 行左右。原因是适配器要吸收的三样东西
（宿主事件循环 / 权限模型 / 消息模型）与宿主差异同阶，SDK 再厚也吸收不掉。

200 行这条判据对「已经自带 MCP 挂载 + 工具白名单 + 会话循环」的宿主（AgentScope 大概率属于
这一类）可能成立，但那要靠 S2 实测确认，不能先写进验收条件。建议把 §11.2 的判据改成：
「适配器只出现宿主 API 调用，不出现 Profile 解析、channel 翻译、参数合并、账本构造」，
用「适配器里有没有 Profile 字段名」来判定，而不是用行数。

### 4.4 净收益怎么算

对第 N 个宿主，省下的是 (N−1) × 7276 行重复代码。两个宿主时总量不降反略升
（SDK 6400 + 适配器 1870 = 8270，比现在 9146 少约 9%），**收益出现在第三个宿主**：
现在接 AgentScope 要写约 2000 行（两份 Runtime 的平均），下沉后约 200~900 行。

## 五、风险清单（按风险降序，每条给验证方法）

| # | 风险 | 为什么会发生 | 怎么验证没改坏 |
| --- | --- | --- | --- |
| R1 | constraints 三分类裁决错：把 `measures[]`/`require_source_uri`/`valid_from` 发进 `additionalProperties:false` 的 server，或反过来把 `measure`/`definition_version` 过滤掉 | D8 那行分歧：Claude 侧根本没有过滤层，SDK 若以 Claude 为基准归一就会丢过滤 | 新增契约用例：固定实测 `tools[0]`，断言 `tools/call.arguments` 恰为 `{measure, definition_version, domain, ...}`，不含三样 b/c 类字段；再真跑 `mcp-server` 一轮，确认不回 `invalid arguments`。回归侧守 `channels.test.mjs` 用例 14（缺必填报错）与 16（纯函数口径） |
| R2 | 稳定段形态/顺序被改：把 `## 标题` 带进 DSH，或把 order 1000 丢掉 | D4 那行分歧：一边是注册表分段、一边是字符串拼接 | `cep-context.test.mjs` 用例 399（order 固定 1000）+ `profile-mount.test.mjs` 用例 1（systemPrompt 含稳定段正文）；再加一条「同一 Profile 两次构建 prompt 逐字节相同」 |
| R3 | Skill 正文丢失：SDK 按 Claude 口径只记路径不读正文 | 见 D1，Claude 侧现状就是不读 | `channels.test.mjs` 用例 8（正文注入稳定段、剥 frontmatter、不产生工具）；契约用例要求「skill 段的 text 非空」 |
| R4 | 账本字段/`ts` 精度/摘要互算漂移：回传后服务端字段校验失败，或 `hash` 复算不上 | D10：两边 `ts` 一个到微秒一个到秒，`decisions` 结构也不同 | `manifest-ledger.test.mjs` 203/266/413（字段一致、摘要覆盖、微秒 +08:00）与 `runtime-ledger.test.mjs` 用例 18（摘要可复算）；再加一条跨运行时同记录复算——**这条现在会红，是已知分歧，先裁决再写测试** |
| R5 | MCP server 命名与聚合被重写后丢确定性：撞名覆盖导致工具路由到另一个 server | `mcp-mount.js:462-493` 的撞名消解是防御性代码，最容易被「精简」掉 | `profile-mount.test.mjs` 用例 5/8/9/25（聚合、合并记账、两次构建一致、撞名加指纹）；`channels.test.mjs` 用例 4/18（只 spawn 一次、引用计数） |
| R6 | 子进程 env 口径统一错：按 DSH 口径会把宿主凭据泄给 Provider 进程；按 Claude 口径可能让依赖环境变量的 CLI 起不来 | D8：两边的承诺相反 | 加一条断言「子进程 env 不含 `*_API_KEY` / `ANTHROPIC_*`」；再真跑 mcp 通道与 cli 通道各一轮（`channels.test.mjs` 用例 1、6） |
| R7 | args 锚定口径统一错：开关参数被 `join(root, ...)` 拼成路径 | D9：DSH 现状就是这么写的 | 新增用例：`args: ["src/server.js", "--port", "8080"]` 断言只有第一个变绝对路径；守 `profile-mount.test.mjs` 用例 10 |
| R8 | 白名单语义降级：DSH 改编后从「默认拒绝」退化成「允许清单」，宿主自带工具泄漏 | 3.2：两种模型强弱不同，最容易只搬名字不搬语义 | `cep-context.test.mjs` 用例 447（白名单 == 已注册工具名）；`runtime-ledger.test.mjs` 用例 14/15/23（tools 为空、canUseTool 拒绝、拒绝清单覆盖）；再加一次人工断言：宿主 Bash/Read 在 agent 内不可见 |
| R9 | 关停路径出现幽灵进程：SDK 与适配器都不再管子进程，或双管 | 3.6：进程归属方改变 | `channels.test.mjs` 用例 18（关一份不掐死另一份）+ `make runtime-smoke`；跑完 `ps` 确认无残留 node 子进程 |
| R10 | 场景记忆丢失：把 `scene-resolver` 当无状态纯函数搬走，DSH 的「零命中沿用上一次」失效 | `scene-resolver.js:246-292` 的记忆是按会话键存的，键是宿主侧对象 | `scene-resolver.test.mjs` + `turn-profile-memory.test.mjs` + `offline-profile.test.mjs` 的 AT-006c；再造一次真实三轮对话，确认第三句不含关键词仍不降级 |

统一回归口径：任何一步改完先跑 `make runtime-test`（守卫 113）与 `make claude-test`（守卫 38），
再跑 `make test`（268）与 `make validate`（14）。**既有断言一条都不许改**——两个守卫脚本按
`CEP_MIN_TESTS` / `CEP_CLAUDE_MIN_TESTS` 计数，删用例同样会红。

## 六、最该优先下沉的三个模块

1. **ProfileClient + JSON 传输**（`profile-client.js` 二份 1177 行 + `cep-client.js` 591 行）。
   两端语义几乎逐字段一致（只有缓存根与 `requestLog` 两处小差），风险最低、收益最大，
   且它是其余一切的地基。先做它还能顺手把「不可达 vs 业务错误」的分流口径钉死——
   这条口径错了，后面的降级判断全部连带出错。
2. **constraints 三分类与入参过滤**（`channels/mcp.js:415-442` + `provider-client.js:358-450`）。
   这是第三方开发者实测卡住的第 4 个坑，也是两端分歧最集中的地方（D2/D3/D8 三行全在这里）。
   下沉它必须先把「a 工具入参 / b 场景级口径留痕 / c 声明性约束」的裁决写进 `sdk/spec/` 的
   契约用例，否则两份实现会各按各的理解分。
3. **MountPlanner**（`mcp-mount.js:97-200 + 349-524` 与 `provider-client.js:191-209`）。
   端点指纹、聚合、命名、候选参数合并是「接新宿主要不要重写 2000 行」的分水岭：产出中性的
   `{servers, toolBindings, toolArguments}` 之后，适配器才可能只剩翻译。

次要但紧随其后的是 **PromptBuilder**（`system-prompt.js` 135 + `index.js:1186-1257`）：
它体量小，却压着 R2 与 R3 两条最高风险的分歧（Skill 正文、段形态），建议与 ① 同期定契约。
