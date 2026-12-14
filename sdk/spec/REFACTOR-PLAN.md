# runtime/ 与 runtime/claude/ 改薄施工方案（S1）

    文档状态：可执行施工方案（不改代码，只描述怎么改）
    输入基线：sdk/spec/{API.md, DECISIONS.md, DECOMPOSITION.md, mount-plan.schema.json, cases/*.json}
    实测日期：2026-12-11，Node v24.22.3
    代码基线（本轮改动前实测全绿）：make validate 14 / make test 268 / make runtime-test 113 / make claude-test 38
    行数口径：全部 wc -l 实测，与 DECOMPOSITION.md 一致（runtime/src 6410、runtime/claude/src 2736）

## 0. 施工前必须接受的三条现实约束

这三条决定了本方案长什么样，先讲清楚，否则后面每条改动都会被误判成「改得不够狠」。

**约束一：每个 src 模块都被既有用例直接 import，删文件等于让守卫计数掉下去。**

    runtime/test/channels.test.mjs     import ../src/channels/{cli,mcp,skill}.js、../src/provider-client.js
    runtime/test/manifest-ledger.test.mjs import ../src/manifest-ledger.js
    runtime/test/profile-client.test.mjs  import ../src/profile-client.js
    runtime/test/provider-client.test.mjs import ../src/provider-client.js
    runtime/test/scene-resolver.test.mjs  import ../src/scene-resolver.js
    runtime/claude/test/profile-mount.test.mjs import ../src/{profile-client,mcp-mount,system-prompt,paths}.js
    runtime/claude/test/runtime-ledger.test.mjs import ../src/{mcp-mount,manifest-ledger,profile-client,runtime}.js
    runtime/claude/test/public-facade.test.mjs import ../src/index.js（断言 9 个具名导出）

因此「整段删除」只能发生在**函数级**（文件内部），文件级只能改成**门面**（re-export 与薄适配）。
守卫脚本 runtime/scripts/run-tests.mjs 的 CEP_MIN_TESTS 是下限，删文件会让测试文件加载失败、总数掉到 113 以下，直接红。

**约束二：SDK 的 MountPlan 形状与两个 Runtime 的既有形状不一致，本方案选择「形状在门面里转」，不改断言。**

    SDK 契约                 Claude 既有                DSH 既有
    servers[名].transport    servers[名].type          无 server 名概念（按 descriptor.key 复用进程）
    skills[].{name,path,providerKey}  skills[].{name,path,declaredPath,...}  无 plan，直接读 SKILL.md
    cliTools[].argsTemplate  cli[].argsTemplate（另有 toolName）  无 plan
    无 providers / mergedProviderIds  providers[] / mergedProviderIds[]  无
    stableSections[]         ——（自己拼 ## 标题）     ctx.systemPrompt.section 逐段

这些差异**不是** D1~D7 的裁决对象，所以一旦直通 SDK 形状，就要连带改十余条断言（见 3.5）。
本方案的规则是：**SDK 形状只出现在适配器内部，模块对外导出的形状与返回字段一律不变。**

**约束三：sdk-ts 尚未完工，施工必须按「已就绪 / 待就绪」分开排。**

    sdk-ts 现状（实测）：
      已就绪  src/{arguments,canonical,errors,paths,prompt-builder}.js
              包名 @cep/cep-sdk-ts，exports 已声明 "." / "./channels/mcp" / "./channels/cli"
      未就绪  src/index.js（exports 指向它）、src/channels/*（目录空）、profile-client、mount-plan、ledger、checkDecoupled

附录 A 给出两个 Runtime 需要 sdk-ts 提供的**完整符号清单**，那是本方案与 sdk-ts 同事的接口契约。

## 一、runtime/（DSH）改造方案

### 1.1 目标分层

    SDK 承担（逻辑下沉）        Profile 拉取与缓存、端点聚合与命名、通道执行（MCP/CLI）、
                               默认参数合并与 {task}、按 inputSchema 过滤、稳定段与提示词、
                               Skill 正文加载、账本记录构造、解耦自检
    门面承担（本地文件不变）    profile-client / provider-client / channels/* / manifest-ledger 的
                               **导出符号、错误类、返回字段**（既有用例锁死）
    适配器承担（宿主接线）      ctx.systemPrompt.section、ctx.tools.register + restrict、agent/pre-step、
                               日志双通道、消息工厂、场景记忆、关停 disposer

### 1.2 逐段改造表（index.js）

| 现有代码（文件:行范围） | 行数 | 改成什么 | 对应 SDK 的哪个函数 | 行为是否变化 |
| --- | --- | --- | --- | --- |
| `runtime/src/index.js:763-783` `registerStableSections` | 21 | 整段删除。`apply` 里直接遍历 `plan.stableSections`：`ctx.systemPrompt.section({ name: section.section, order: SECTION_ORDER, text: section.content })`。空正文段由 SDK 提前剔除，告警改从 `plan.warnings` 统一播报 | `buildMountPlan` → `stableSections` / `systemPrompt` | 否（段名、正文逐字、order 1000 全不变） |
| `runtime/src/index.js:793-800` `registerUnavailableSection` | 8 | 保留。降级（`mounted === null`）不在 SDK 契约内 | 无 | 否 |
| `runtime/src/index.js:1001-1021` `registerSkillSections` | 21 | 改成调 `loadSkillBodies(plan)` 拿 `[{ providerKey, name, path, body }]`，逐条注册，**段名必须是 `context:skill:<providerKey>`、order 必须是 1001** | `loadSkillBodies`（D1 实现要点） | 否（段名与 order 被 `spec-switch.test.mjs:787`、`channels.test.mjs:556-557` 锁死，必须照抄） |
| `runtime/src/index.js:822-908` `registerCepTools` | 87 | 缩到约 45 行：删 `PURPOSE_BY_TOOL` 门禁、`resolveProviderId` 调用、`resolveChannel` 判定；改为「`plan.allowedTools` / `plan.cliTools` 反查本工具是否可挂 + `spec` 提供元数据」后注册 | `buildMountPlan` → `mcpServers` / `allowedTools` / `cliTools`；`buildAllowlist` | **是（A5、A6）** |
| `runtime/src/index.js:919-984` `buildToolDefinition` | 66 | 缩到约 40 行：删 `channel_config.default_arguments` 与 `argument_defaults` 的本地合并、删 `{task}` 替换（这两件事交给 `provider-client.read`，后者调 SDK）；保留 ToolDefinition 外壳（`parameters` / `output.render`）与 `execute` | `mergeToolArguments` | 否（合并结果逐字段一致） |
| `runtime/src/index.js:1028-1033` `normalizeConstraints` | 6 | 保留（回合段渲染与空约束提示仍需要） | 无（`filterArguments` 只做入参侧） | 否 |
| `runtime/src/index.js:1070-1080` `toolsForTurn` | 11 | 判定源从「已注册名」换成「`plan.allowedTools` 里的 MCP 名 + `plan.cliTools` 名」 | `buildAllowlist` | **是（A6）** |
| `runtime/src/index.js:176-493` `apply` | 318 | 缩到约 250 行：挂载期改 `fetchProfile` + `buildMountPlan`；三处接线保留（见 1.3）；删掉对 `registerStableSections` / `registerSkillSections` / `PURPOSE_BY_TOOL` 的调用 | `fetchProfile`、`buildMountPlan` | **是（A1 副作用、A7 文案）** |
| `runtime/src/index.js:1186-1240` `renderTurnContextText` + `:1254-1257` `renderToolConstraints` | 59 | **保留不动**。契约的 7 个函数里没有「回合文本」这一项（DECOMPOSITION §3.4 已说明它在 Claude 侧没有投递点），因此它不属可下沉部分 | 无 | 否 |
| `runtime/src/index.js:1087-1174` `formatFragments` / `renderFragment` / `fragmentSource` / `fragmentBody` / `pickString` / `safeStringify` | 64 | **保留不动**（片段→文本是 DSH 展示口径，契约未覆盖） | 无 | 否 |
| `runtime/src/index.js:1269-1340` `extractTaskText` / `isUserAuthored` / `messageText` / `wasInjected` / `markInjected` | 45 | **保留不动**（绑死 DSH 的 `source.kind === 'user'` 与 turn 语义） | 无 | 否 |
| `runtime/src/index.js:1350-1395` `loadCreateUserMessage` / `createUserMessageFallback` / `deepFreeze` | 34 | **保留不动**（动态加载 `@deepseek-ai/dsh-llm`） | 无 | 否 |
| `runtime/src/index.js:510-529` `mountProfile` / `:544-554` `warnStaleOnce` / `:564-642` `normalizeConfig` / `:658-708` `createLogger` / `:723-730` `describeAgeMs` / `:732-739` `describeError` / `:748-754` `highResNow` | 20+11+79+51+8+8+7 | **保留不动**。其中 `mountProfile` 的 failOpen 分级必须保留（SDK 的 fetchProfile 只负责「抛什么」，降级策略是适配器的） | 无 | 否 |

### 1.3 逐段改造表（其余模块）

| 现有代码（文件:行范围） | 行数 | 改成什么 | 对应 SDK 的哪个函数 | 行为是否变化 |
| --- | --- | --- | --- | --- |
| `runtime/src/profile-client.js:300-587`（`createProfileClient` + `fetchProfile`） | 288 | 改成约 90 行门面：内部调 `fetchProfile`，**把 SDK 的 `CepApiError` 转换成 `cep-client.js` 的本地 `CepApiError`（保留 `allowContinue`）**，并把返回形状转成既有 `{ profile, source, stale, fetchedAt, etag, ttlSeconds }`；`readCached` / `stalenessOf` / `memorySize` / 磁盘缓存目录约定保留在门面 | `fetchProfile` | **是（A7：告警文案由门面重写）** |
| `runtime/src/profile-client.js:214-282` `assertProfile`、`:127-137` `resolveCepHome` | 69+11 | 保留（`assertProfile` 被 Claude 侧同名模块与 DSH 共用口径；磁盘缓存根是本仓库约定） | 无 | 否 |
| `runtime/src/provider-client.js:350-460`（`read` 的默认参数合并与 `{task}` 替换） | 111 | 合并部分换成 `mergeToolArguments(tool, callArgs, { task, warnings })`；发出去之前的选参改由通道侧 `filterArguments` 负责 | `mergeToolArguments`、`filterArguments` | 否（合并优先级与占位符语义逐条对齐） |
| `runtime/src/provider-client.js:105-136/149-170/191-209`（`providerIdFor` / `resolveChannelName` / `channelConfigFor`） | 32+22+19 | 保留导出（`provider-client.test.mjs` 直接 import `providerIdFor`、`resolveChannelName`）；`read` 改为优先吃调用方给的 `providerId`（来自 plan），解析函数只作回退 | 无 | **是（A6）** |
| `runtime/src/channels/mcp.js:172-256` `normalizeServerConfig`（env 在 195、args 在 234-235、key 在 259） | 85 | env 收窄成 `{ ...channel_config.env 的字符串值, ...providerEnv }`（删 `...process.env`）；args 改成 `looksLikePath` 命中才 `anchorPath`；`root_hint` 缺失时 root 传 `null`（不锚定），`cwd` 仍回落到代码根 | `buildMountPlan`（mcpServers/env/args 口径）、`anchorPath`、`looksLikePath` | **是（A1、A2）** |
| `runtime/src/channels/mcp.js:415-442` `selectArguments` | 28 | 保留为约 35 行 wrapper：先 `filterArguments(tool.inputSchema, args)` 拿 `{ args, dropped }`，再从 `defaults` 补 `required` 缺失项并算 `missing`（`missing` 语义只有本地有） | `filterArguments` | 否（`dropped` 字典序由 SDK 保证） |
| `runtime/src/channels/mcp.js:283-414`（`parseEvidenceText` / `toInternalResult`） | 132 | 保留 | 无 | 否 |
| `runtime/src/channels/mcp.js:443-1186`（连接生命周期：`openStdioConnection`、`openHttpConnection`、`REGISTRY`、`acquire`、`create`、`shutdownAll`、`activeConnectionCount`） | 744 | 改成约 120 行门面：连接与引用计数交给 SDK 的 MCP 执行器；本地只保留错误类 re-export、`create` 的 options 转译、`shutdownAll` 与 `activeConnectionCount` 的透传 | `@cep/cep-sdk-ts/channels/mcp` | 否（引用计数语义必须一致，见 R4） |
| `runtime/src/channels/cli.js:263-345`（`create` 的 env 与命令解析，env 在 289） | 83 | env 同样收窄；命令解析显式保留「`node`→`process.execPath`、含分隔符→锚定、裸名交给 PATH」三条 | `@cep/cep-sdk-ts/channels/cli`、`anchorPath` | **是（A1）** |
| `runtime/src/channels/cli.js:107-126` `resolveRoot`、`:137-170` `expandTemplate`、`:184-198` `expandArgsTemplate`、`:212-244` `toInternalResult`、`:412-468` `runCommand` | 20+34+15+33+57 | 保留导出与实现（`channels.test.mjs:53-61`、用例 6/19/20/21/22/23/24/25 全部锁这 5 个符号）；`runCommand` 若 SDK 有执行器则改薄成调用，`timeoutMs` 语义与 SIGKILL 必须一致 | `@cep/cep-sdk-ts/channels/cli`（若提供） | 否 |
| `runtime/src/channels/skill.js:277-331` `injectSkills` | 55 | 改成约 12 行 wrapper：调 `loadSkillBodies`，把结果映射成既有 `{ injected: [{sectionName, text, providerId, path}], failed: [] }` | `loadSkillBodies` | 否（wrapper 负责 `context:skill:` 命名，SDK 只给 providerKey） |
| `runtime/src/channels/skill.js:120-154`（`stripFrontmatter` / `readSkillBody`） | 35 | 保留（用例 8 与 16 直接 import `stripFrontmatter`） | 无 | 否 |
| `runtime/src/manifest-ledger.js:252-347` `buildManifestRecord` | 96 | 改成约 60 行 wrapper：调 `buildLedgerRecord`，**`ts` 必须微秒 +08:00（与 `nowIsoShanghai` 逐字节一致）**，`conflicts` / `dropped` / `runtime_usage` 的默认值按既有口径补齐 | `buildLedgerRecord` | 否（`manifest-ledger.test.mjs:413-416` 锁死微秒格式） |
| `runtime/src/manifest-ledger.js:397-550`（`createManifestLedger` / `flushOnce` / 幂等重试）、`:358-378` `postManifestBatch`、`:101-145` `newUlid` / `nowIsoShanghai`、`:204-211` `contentDigest` | 154+21+45+8 | **保留不动**。SDK 契约明确不含「回传器」，Claude 侧至今没有 flush 能力（DECOMPOSITION §二「账本字段与摘要」行） | 无 | 否 |
| `runtime/src/scene-resolver.js`（330）、`runtime/src/capability.js`（314）、`runtime/src/cep-client.js`（591） | 1235 | **不动**。场景解析（含会话记忆）、能力域凭证、JSON 传输都不在 7 个函数里；`cep-client.js` 还是四条直连端点的唯一网络出口 | 无 | 否 |
| 新增 `runtime/src/roots.js` | 0 → 约 40 | 把 `mcp.js:62`、`cli.js:36`、`skill.js:39` 三份重复的 `ROOT_HINTS` 合成一份，路径从本文件位置推导 | 无（`pathRoots` 的取值来源） | 否 |
| 新增 `runtime/src/sdk.js` | 0 → 约 30 | 唯一的 SDK 入口：集中 import、把 SDK 错误类映射到本地类、导出 `sdk()` 单例 | 全部 | 否 |

### 1.4 必须保留的三处接线（照抄，不要重构）

| 接线 | 位置 | 保留要求 | 锁死它的用例 |
| --- | --- | --- | --- |
| `ctx.systemPrompt.section` | 稳定段 order 1000、Skill 段 order 1001，**正文不带 `## 标题`** | 段名=Profile 段名；Skill 段名=`context:skill:<providerKey>`；空正文段跳过 | `cep-context.test.mjs:399-423`（正文逐字 + order 1000）、`channels.test.mjs:553-563`、`spec-switch.test.mjs:742-807`（`context:skill:` 前缀） |
| `ctx.tools.register` + `agent.ctx.tools.restrict` | 全局注册后，在 `agent/created` 上 restrict | **restrict 的名单必须是「注册名」（Profile 原名），不能直接用 `plan.allowedTools` 的 `mcp__<server>__<tool>` 形态**；且保持 Profile 声明顺序 | `cep-context.test.mjs:430`（注册名与顺序）、`:447-459`（restrict 名单等于注册名、且不含 bash/read/write/edit） |
| `agent/pre-step` | `prepend: true` 的 waterfall，追加一条 `source.kind = 'cep-context'`、`form = 'snapshot'` 的 user 消息 | 同一 turn 只注入一次；文本含 `manifest_id：manifest_`、`场景：`、工具行、`引用工具结果时标注来源`；不得含片段正文 | `cep-context.test.mjs:461-486`、`:519-531`、`channels.test.mjs:347`（注入后仍能取数） |

### 1.5 行为变化逐条（DSH）

**A1（D3）stdio / cli 子进程 env 收窄：从继承 `process.env` 改为只下发最小集。**

- 现状：`channels/mcp.js:195`、`channels/cli.js:289` 都是 `{ ...process.env, ...extraEnv, ...overrideEnv }`。
- 改后：`{ ...channel_config.env 的字符串值, ...options.providerEnv }`；**PATH / HOME / CEP_BASE_URL 必须由适配器显式放进 `providerEnv`**（SDK 不替宿主猜，见 `cases/channel-dispatch.json` 的 `mcp-stdio-basic`，期望 `env: {}`）。
- 影响用例：**经 grep 确认，无任何断言检查子进程 env 内容**（`grep -n "process\.env" runtime/test/*.mjs` 只有 `spec-switch.test.mjs:348` 一处，且那是给别的东西拼 env）。但有两个隐性依赖必须实测：
  - `channels.test.mjs:496`（cli 用例 6）`command: 'node'` → `cli.js` 换成 `process.execPath`，不依赖 PATH，仍绿；
  - `channels.test.mjs:1088`（用例 26）用 `process.execPath` 绝对路径，仍绿；
  - 真实部署里裸命令（如 `cepctl`）依赖 PATH，**少了 PATH 会 ENOENT 而测试照样全绿**，见 R1。

**A2（D4）args 只锚定「像路径」的参数。**

- 现状：`channels/mcp.js:235` 把所有非绝对参数 `join(root, item)`，`--port` 会变 `/repo/--port`。
- 改后：`looksLikePath()` 命中才 `anchorPath`；版本号（`0.3.337`）不算扩展名；`root_hint` 缺失时**不锚定**（`root = null`），靠 `cwd` 兜底。
- 影响用例：
  - `channels.test.mjs:101-102`、`:315-316` 带 `root_hint: 'cep'`，args 首个是 `runtime/test/fixtures/...mjs`（含分隔符→像路径），仍锚定，绿；
  - `channels.test.mjs:1088-1123`（用例 26）**没有 root_hint**，`args: [FAKE_MCP]` 从「锚到代码根」变成「原样保留 + cwd=代码根」，语义等价，**仍需实测确认**（R7）；
  - `channels.test.mjs:702-720`（用例 15）`root_hint: 'moon'` 在 `resolveRoot` 阶段就抛错，不进入 args 处理，绿；
  - `grep` 确认**没有**断言「所有相对参数都被锚定」（用例 6 的 `--measure` 回显是 CLI 模板，走 `expandArgsTemplate`，与 args 锚定是两条路）。

**A3（D5）root_hint 参与端点签名：对 DSH 无行为变化。**

- `channels/mcp.js:259` 的连接键已含 `cwd`，而 `cwd` 由 `resolveRoot(root_hint)` 推导 —— 不同 `root_hint` 本来就是两个进程。
- 经 grep 确认，DSH 侧**没有**端点签名概念，**无影响**。

**A4（D2）constraints 三分类过滤：DSH 已有过滤，改为 SDK 承担。**

- 现状 `channels/mcp.js:415-442` 已按 `inputSchema.properties` 取交集，`measures` / `require_source_uri` / `valid_from` 已在 dropped 里。
- 改后语义不变，但顺序保证改由 SDK 给（`dropped` 按字典序升序）。本地 `selectArguments` 只补 `required` 与 `missing`。
- 影响用例：`channels.test.mjs:864-873`（用例 16）断言 `{ args:{a,b}, dropped:['noise'], missing:[] }`，wrapper 保持即可；`channels.test.mjs:682`（用例 14 缺必填报错）依赖 `missing`，不能丢。

**A5 工具门禁取消（`PURPOSE_BY_TOOL`）。**

- 现状：表外工具名跳过并 warning（`index.js:834-838`）；改后：凡 `plan` 认到的工具都注册。
- 影响用例：`cep-context.test.mjs:430` 的 Profile 只有 `query_metric` / `query_ontology` / `search_kb`，三个都在表内，**断言不变**；但真实 Profile 若出现新工具名，DSH 会比以前多出工具（与 Claude 侧对齐，属修正）。

**A6 Provider 归因从「逐工具 provider_id」变为「聚合后的 server 名」。**

- 影响：日志「工具通道归属」与账本 `tools_supplied` 的 provider 归属；无用例断言。
- 必须保留的能力：`provider-client.read` 仍然要能按 `provider_id` 回查 `providers[]` 的 `channel_config`（`channelConfigFor`），因此**调用方要继续把 `spec.channel_config` 传下去**，不要只传 server 名。

**A7 文案与错误类不得跨包漂移（不是裁决，是约束）。**

- SDK 的离线/拒绝告警必须仍含 `CEP 不可达`、`缓存时刻`、`缓存` 这几个片段，否则 4 条断言会红（清单见 3.4）。
- 若 SDK 文案不同，由 `profile-client` 门面**重写文案**，不要改测试。
- `CepApiError` 必须仍是 `cep-client.js` 的类（`index.js:521` 靠 `instanceof` 决定 Fail-Closed）；SDK 的业务错误要在门面里转换，否则 403 会静默退化成 failOpen（R2）。

**A8 账本 ts 保持微秒。**

- `manifest-ledger.test.mjs:413-416` 锁死 `2026-12-08T14:00:00.000000+08:00` 与正则 `\.\d{6}\+08:00$`；SDK 的 `buildLedgerRecord` 必须一致（D6 以 DSH 为准）。

## 二、runtime/claude/（Claude）改造方案

### 2.1 目标分层

    SDK 承担        Profile 拉取、接入计划（聚合/命名/环境/锚定）、systemPrompt（含 Skill 正文）、
                    账本记录构造、解耦自检
    门面承担        mcp-mount / system-prompt / profile-client / manifest-ledger / paths 的导出与既有形状
    适配器承担      query() 调用、消息摘要与失败归类、四层权限落地、AbortController、账本落盘

### 2.2 逐段改造表

| 现有代码（文件:行范围） | 行数 | 改成什么 | 对应 SDK 的哪个函数 | 行为是否变化 |
| --- | --- | --- | --- | --- |
| `runtime/claude/src/mcp-mount.js:151-164` `endpointSignature` | 14 | 改成调 SDK 的端点签名（**必须含 `root_hint`**，D5）；本地只保留 `export` 与 `sameConfig` 的等价实现 | `buildMountPlan` 内部签名 / `canonicalJson` + `fingerprint8` | **是（B1）** |
| `runtime/claude/src/mcp-mount.js:236-327` `toServerConfig` | 92 | 改成约 55 行：调 SDK 产出后做 **`transport` → `type` 映射**，并按既有形状只留 `{ type, command, args, env }` / `{ type, url, headers }`；PATH / HOME 由 `runtime.js` 走 `providerEnv` 注入 | `buildMountPlan` → `mcpServers` | **是（B2）** |
| `runtime/claude/src/mcp-mount.js:349-634` `buildMountPlan` | 286 | 缩到约 120 行薄映射：调 SDK，再补出既有字段 `tools[]`、`providers[]`、`mergedProviderIds[]`、`skills[].declaredPath`、`cli[]`、`debug[]`、`deniedTools` | `buildMountPlan`、`buildAllowlist` | **是（B3、B5）** |
| `runtime/claude/src/mcp-mount.js:136-141` `sanitizeServerName`、`:644-665` `findMissingAssets` | 6+22 | 保留导出与语义（`public-facade.test.mjs:46` 断言 `sanitizeServerName('a b') === 'a_b'`）；若 SDK 提供同名实现则 re-export | `buildMountPlan`（命名）、`loadSkillBodies`（存在性校验） | 否 |
| `runtime/claude/src/mcp-mount.js:683-721` `buildPermissionOptions` | 39 | 保留四层（`tools: []` / `disallowedTools` / `allowedTools` / `canUseTool`）；`canUseTool` 里**增加 D2 过滤**：放行前剔除声明性键，`decisions` 仍记拒绝 | `filterArguments` + 声明性键清单（附录 A.3） | **是（B4）** |
| `runtime/claude/src/system-prompt.js:129-135` `composeSystemPrompt` | 7 | 直接 `return plan.systemPrompt`（SDK 已拼好稳定段 + 工具段） | `buildMountPlan` → `systemPrompt` | **是（B5：Skill 正文进入 prompt）** |
| `runtime/claude/src/system-prompt.js:32-53` `buildSystemPrompt` | 22 | 改成读 `plan.stableSections` 逐段拼（保留导出，供旧调用方与用例 1） | `buildMountPlan` → `stableSections` | 否（`## 段名` 形态与缺名回落 `unnamed` 由 SDK 保） |
| `runtime/claude/src/system-prompt.js:71-117` `buildToolPolicySection` | 47 | 改成约 15 行：从 `plan.systemPrompt` 里切出「## 可用工具与口径」之后的部分（保留导出，不删符号） | `buildMountPlan` → `systemPrompt` | 否（正文来自 SDK，逐字一致） |
| `runtime/claude/src/manifest-ledger.js:126-242` `buildManifestRecord` | 117 | 缩到约 55 行 wrapper：调 `buildLedgerRecord`，**`ts` 改微秒（D6）**，`decisions.mount/turns/runtime` 的拼装仍由本函数做 | `buildLedgerRecord` | **是（B6）** |
| `runtime/claude/src/manifest-ledger.js:84-91/279-291`（`contentDigest` / `append`） | 8+13 | 保留（`runtime-ledger.test.mjs:384` 要求 `record.hash === contentDigest(record)`） | `contentDigest` | 否 |
| `runtime/claude/src/profile-client.js:455-564` `fetchProfile` | 110 | 改成约 90 行门面：调 SDK `fetchProfile`，转回既有 `{ profile, etag, source, stale }`，保留 `requestLog`（`checkDecoupled` 的证据）与 `stalenessOf` | `fetchProfile` | **是（B7 文案）** |
| `runtime/claude/src/profile-client.js:149-223` `assertProfile`、`:388-399` `stalenessOf` | 75+12 | 保留 | 无 | 否 |
| `runtime/claude/src/paths.js:44-49` `ROOT_HINTS` | 6 | 保留常量与导出（`CODE_ROOT` 被 `profile-mount.test.mjs:26,374` 使用），值改成传给 `buildMountPlan` 的 `pathRoots` | `buildMountPlan` → `options.pathRoots` | 否 |
| `runtime/claude/src/paths.js:60-64` `isoWithOffset` | 5 | 保留；`buildLedgerRecord` 不再用它，`checkDecoupled` 的 detail 仍用 | 无 | 否 |
| `runtime/claude/src/runtime.js:389-425` `mount` | 37 | 改成：`fetchProfile` → `buildMountPlan(profile, { pathRoots: ROOT_HINTS, nodeExecutable: process.execPath, providerEnv: { PATH, HOME, ...providerEnv } })` → `loadSkillBodies` → `composeSystemPrompt`；`findMissingAssets` 保留 | `fetchProfile`、`buildMountPlan`、`loadSkillBodies` | **是（B1/B2/B5）** |
| `runtime/claude/src/runtime.js:669-722` `checkDecoupled` | 54 | 保留结构（4 个 check、顺序、detail 文案）；可改成把适配对象喂给 SDK `checkDecoupled`，但**返回字段与 `requestCount` 语义必须不变** | `checkDecoupled` | 否 |
| `runtime/claude/src/runtime.js:455-654` `runTurn` | 200 | **保留不动**（宿主接线）。仅在 `permission` 构造处接 D2 | 无 | 否 |
| `runtime/claude/src/runtime.js:115-317`（`classifyTurnFailure` / `summarizeMessage` / `extractToolResultText` / `inlineJson`） | 203 | **保留不动**（绑死 Claude 消息模型与凭据边界，契约未覆盖） | 无 | 否 |
| `runtime/claude/src/index.js:28-86` 公共门面 | 59 | 保留全部既有导出；新增 SDK 的再导出（`loadSkillBodies` 等）**只能追加，不能删** | 全部 | 否（`public-facade.test.mjs:22-32` 断言 9 个符号存在，`:46` 断言可调用） |

### 2.3 行为变化逐条（Claude）

**B1（D5）端点签名纳入 `root_hint`。**

- 影响：同一端点、不同 `root_hint` 会分裂成两个 server 条目（此前会被合并）。
- 影响用例：`profile-mount.test.mjs:321-340`（用例 8）三个 Provider 共用 `shared` 配置（**同一 `root_hint: 'cep'`**），合并结果不变，绿。
- `profile-mount.test.mjs:418-444`（用例 25）两个端点无 `root_hint`，仍产生 2 个条目；指纹后缀的**具体值会变**，但该用例只断言条数与 args，绿。

**B2（D3 口径对齐）`env` 只含 `channel_config.env` + `providerEnv`。**

- 现状 `mcp-mount.js:311-313` 硬塞 `PATH` / `HOME`；改后由 `runtime.js` 通过 `providerEnv` 传入，**集合不变**。
- 影响用例：`profile-mount.test.mjs:304-319`（用例 7）`deepEqual({ type:'http', url })`，http 形态无 env，绿；stdio 形态无用例做 env 的 `deepEqual`，**经 grep 确认无影响**。

**B3 计划形状保持旧样（不直通 SDK）。**

- `tools[]`（含 `allowedName`）、`providers[]`、`mergedProviderIds[]`、`skills[].declaredPath`、`cli[]`、`debug[]` 全部由映射层补齐。
- 不做这件事的后果见 3.5（会连带十余条断言）。

**B4（D2）canUseTool 增加声明性键过滤。**

- 现状：Claude 侧无过滤层，提示词还把 `valid_from` 当「调用时原样带上」。
- 改后：`canUseTool` 放行前剔除**声明性键**（`require_source_uri`、`valid_from`、`measures`），`updatedInput` 用剔除后的对象。
- 影响用例：`runtime-ledger.test.mjs:216-238`（用例 15）传入 `{ measure:'转运时效' }`，`measure` 是工具入参，过滤后 `deepEqual` 仍成立，绿；`Bash` 仍是 deny，`:228` 不变。
- **需实测确认**：Claude Agent SDK 的 `canUseTool` 拿不到 MCP 工具的 `inputSchema`（schema 是握手后由 SDK 持有的），所以只能按「已知声明性键名」剔除，做不到 `filterArguments` 那种按 schema 裁剪。若 S2 实测确认拿得到 schema，再升级为完整 `filterArguments`。

**B5（D1）Skill 正文进入 systemPrompt（新增能力）。**

- 现状：`system-prompt.js` 全文无 skill，正文从不进 prompt。
- 改后：`composeSystemPrompt` 返回 `plan.systemPrompt`，其中含 `loadSkillBodies` 拼好的 Skill 段。
- 影响用例：**经 grep 确认无现有断言被推翻**（`profile-mount.test.mjs` 的 skill 用例 6/26 只调 `buildMountPlan`，不调 `composeSystemPrompt`；`runtime-ledger.test.mjs` 的 Profile `providers: []`）。需要**新增**一条断言（用例 28）：含 skill 的 Profile 其 `composeSystemPrompt` 必须包含 SKILL.md 正文，且不含 frontmatter。新增用例只会抬高计数，不触发 `CEP_CLAUDE_MIN_TESTS`。

**B6（D6）账本 `ts` 从秒改微秒。**

- 这是唯一一条**必须改断言**的行为变化，见 3.1。
- `dayOf()`（`manifest-ledger.js:94-95`）用 `isoWithOffset(...).slice(0,10)`，精度提升不影响分目录。

**B7 文案约束同 A7。**

- `profile-mount.test.mjs:182-183` 断言 `CEP 不可达` 与 `缓存时刻`，`:407` 断言 `缓存`；SDK 文案不同则由 `profile-client` 门面重写。

## 三、会被推翻的现有断言（逐条 grep 过）

### 3.1 必须改：1 条

| 用例文件:行 | 现断言 | 为什么要改 | 改成什么 |
| --- | --- | --- | --- |
| `runtime/claude/test/runtime-ledger.test.mjs:385` | `assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/)` | D6 裁决：账本 `ts` 精度以 DSH 为准改为微秒（审计凭证不能同秒并列）。现正则只认秒，微秒会多出 `.000000` 而失配 | `assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+08:00$/)`（与 `runtime/test/manifest-ledger.test.mjs:416` 同一正则） |

### 3.2 契约与实现冲突、但本方案选择「不改断言」：1 条（需 Lead 确认口径）

| 用例文件:行 | 现断言 | 冲突点 | 本方案的处理 |
| --- | --- | --- | --- |
| `runtime/test/channels.test.mjs:582`（用例 9） | `assert.equal(readRequests.length, 1, '未声明通道必须回到旧的直读端点')` —— Profile 的工具**删掉 `channel` 与 `channel_config`** 后，必须仍注册并走 `POST /v1/providers/{id}/read` | `API.md` §3.2 处理顺序第 1 条写「channel 缺失或空串 → 按 mcp（向后兼容旧 Profile）」，而 DSH 的历史口径是「缺失 → http」。照契约直通时，`buildMountPlan` 会因为缺 `transport` 抛 `MountConfigError`，`apply` 直接失败，这条用例必红 | **在适配器里补一步归一**：调 `buildMountPlan` 之前，给 `channel` 为空的工具补成 `'http'`（并在改造记录里标成遗留兼容）。这样断言不改、契约不改，两个 Runtime 的行为差异留在适配器里并且显式可见 |

如果 Lead 决定「按契约直通、DSH 也改成缺失→mcp」，那这条断言必须改成「未声明通道按 mcp 挂载」，并新增一条覆盖「无 transport 时拒绝启动」的用例 —— 两选一，不要两头都不动。

### 3.3 经 grep 确认「不会推翻任何现有断言」的裁决

| 裁决 | 结论 | grep 证据 |
| --- | --- | --- |
| D1 Skill 正文注入（Claude 新增） | **无影响**，只新增用例 | `grep -rn "skills\|composeSystemPrompt\|systemPrompt" runtime/claude/test/runtime-ledger.test.mjs` 只有 `:141 skills: []`（init 消息字段）；`profile-mount.test.mjs` 的 skill 用例 6/26 不调 `composeSystemPrompt` |
| D2 constraints 过滤 | **无影响**（两边都已有或可保持） | DSH 已过滤（`channels.test.mjs:864-873` 断言 dropped/missing，wrapper 可保）；Claude 用例 15 传入的 `measure` 属工具入参，过滤后 `updatedInput` 依然深等 |
| D3 env 最小集（DSH 行为变化） | **无影响** | `grep -rn "process\.env" runtime/test/*.mjs` → 仅 `spec-switch.test.mjs:348`（给被测对象拼 env，不是断言子进程 env）；`grep -n "PATH\|HOME" runtime/test/channels.test.mjs runtime/test/provider-client.test.mjs` → 0 命中 |
| D4 args 锚定（DSH 行为变化） | **无影响** | `grep -n "root_hint" runtime/test/channels.test.mjs` 共 15 处，全部是 `'cep'` 或错误用例 `'moon'`；**没有**断言「相对参数一律被锚定」；用例 26（`channels.test.mjs:1088`）无 root_hint 时靠 `cwd` 兜底 |
| D5 root_hint 参与签名 | **无影响** | Claude 侧 `grep -rn "root_hint" runtime/claude/test/*.mjs` 只有 `'cep'`（成功例）与 `'unknown_root'`（错误例），没有「仅 root_hint 不同仍合并」的断言；DSH 侧连接键已含 `cwd`（`channels/mcp.js:259`） |
| D7 systemPrompt 双形态 | **无影响** | DSH 只需 `stableSections`（`cep-context.test.mjs:415` 断言 order 1000、正文逐字）；Claude 只需 `systemPrompt`（`profile-mount.test.mjs:145-150` 断言包含稳定段正文与 `definition_version：v2.3`） |

### 3.4 文案锁死清单（禁止改断言，必须由门面/SDK 满足）

| 用例文件:行 | 被锁死的片段 |
| --- | --- |
| `runtime/test/profile-client.test.mjs:254` | `CEP 不可达` |
| `runtime/test/profile-client.test.mjs:287` | `缓存` |
| `runtime/test/offline-profile.test.mjs:380` | 子进程 stderr 里出现 `CEP 不可达`（走 `ctx.logger.warn` 双写） |
| `runtime/claude/test/profile-mount.test.mjs:182-183` | `CEP 不可达`、`缓存时刻` |
| `runtime/claude/test/profile-mount.test.mjs:407` | `缓存` |

### 3.5 形状锁死清单（若直通 SDK 形状，这些会连带红 —— 本方案用「门面转形状」规避）

| 用例文件:行 | 断言依赖的旧形状 | SDK 的差异 |
| --- | --- | --- |
| `runtime/claude/test/profile-mount.test.mjs:314-318` | `plan.servers.metric_platform` 深等 `{ type:'http', url }` | SDK 用 `transport` 而非 `type` |
| `runtime/claude/test/profile-mount.test.mjs:253-258` | `plan.tools[]`、`plan.allowedTools` 的具体成员 | SDK 无 `tools[]`（只有 `allowedTools` 与 `toolArguments`） |
| `runtime/claude/test/profile-mount.test.mjs:336-339` | `plan.mergedProviderIds[0].providerIds`、`plan.providers.length` | SDK 不产出这两个字段 |
| `runtime/claude/test/profile-mount.test.mjs:468` | `skill.declaredPath`（相对声明路径） | SDK 的 `skills[]` 只有 `{name,path,providerKey}`，`additionalProperties:false` |
| `runtime/claude/test/profile-mount.test.mjs:299-301` | `plan.cli` / `plan.debug` 长度 | SDK 叫 `cliTools`，且无 `debug[]`（只有 `debugEndpoint`） |
| `runtime/claude/test/public-facade.test.mjs:22-32` | 门面 9 个具名导出 | 若把 `endpointSignature` 等下沉后忘了再导出，这门面就缺符号 |
| `runtime/test/cep-context.test.mjs:447-453` | `restrict` 名单是 Profile 原名 | `plan.allowedTools` 是 `mcp__server__tool` 形态 |

## 四、施工顺序（13 步 = 1 步前置 + 7 步 DSH + 5 步 Claude，每步之后必须全绿）

铁律：**每一步只做一件事，且这一步的验证命令必须绿着结束**。不允许「改到一半全是红的」。
回退方式统一为 `git restore -- <改过的路径>`（基线 `868b809` 已入库且工作区干净；`sdk/` 与 `sdk/ts/` 是未跟踪目录，**回退命令里绝不能出现这两个路径**），新增文件用 `rm` 删。

| 步 | 阶段 | 改哪个文件 | 具体动作 | 改完怎么验证 | 失败怎么回退 |
| --- | --- | --- | --- | --- | --- |
| 0 | 前置 | 无 | 1) 四个基线全跑一遍并记下计数；2) 确认 sdk-ts 可被解析：`node -e "import('./sdk/cep-sdk-ts/index.js')"`；3) 逐条核对附录 A 的符号是否已存在 | 四条命令全绿 + import 成功 | 不涉及改动。sdk-ts 未就绪 → 只能做第 1、2 步，其余等 SDK |
| 1 | DSH | 新增 `runtime/src/roots.js`；改 `channels/mcp.js:62`、`channels/cli.js:36`、`channels/skill.js:39` 三处 `ROOT_HINTS` 改为 import | 三份重复常量合成一份，路径从模块位置推导 | `make runtime-test`（113） | `rm runtime/src/roots.js` + `git restore -- runtime/src/channels` |
| 2 | DSH | `channels/mcp.js:195/232-235`、`channels/cli.js:289`、`index.js`（构造 `providerEnv`） | **先做行为、后做结构**：A1（env 最小集，PATH/HOME/CEP_BASE_URL 由适配器注入）+ A2（args 形态锚定，`root_hint` 缺失不锚定） | `make runtime-test`（113）+ 手工：`make runtime-smoke`；跑完后用 `pgrep -f fake-mcp` 确认无残留 | `git restore -- runtime/src` |
| 3 | DSH | 新增 `runtime/src/sdk.js` | 只加文件，不改调用点：集中 import、错误类映射表、`sdk()` 单例。**此步不产生任何行为变化** | `make runtime-test`（113） | `rm runtime/src/sdk.js` |
| 4 | DSH | `channels/mcp.js:443-1186`、`channels/cli.js:263-345` | 连接/执行主体换 SDK 执行器，错误类 re-export，`shutdownAll`/`activeConnectionCount` 透传；`parseEvidenceText`/`selectArguments`/`expandTemplate` 等导出原样保留 | `make runtime-test`（113），重点看用例 1/2/4/5/11/17/18/19/26 | `git restore -- runtime/src/channels` |
| 5 | DSH | `provider-client.js:350-460`、`channels/mcp.js:415-442` | A4/A8：合并与 `{task}` 换 `mergeToolArguments`；`selectArguments` 变 `filterArguments` 的 wrapper（保留 `missing`） | `make runtime-test`（113），重点用例 6/14/16/26 | `git restore -- runtime/src/provider-client.js runtime/src/channels/mcp.js` |
| 6 | DSH | `index.js:176-493/763-783/822-908/919-984/1001-1021/1070-1080` | 挂载期换 `fetchProfile`+`buildMountPlan`+`loadSkillBodies`；A5（门禁取消）、A6（plan 驱动工具集）；**三处接线照 1.4 保留** | `make runtime-test`（113）+ `make runtime-smoke`，重点用例 399/425/447/461/488 与 channels 用例 8 | `git restore -- runtime/src/index.js` |
| 7 | DSH | `manifest-ledger.js:252-347`、`profile-client.js:300-587` | A7/A8：记录构造换 `buildLedgerRecord`（ts 微秒），`fetchProfile` 换 SDK + 文案重写 + `CepApiError` 转换 | `make runtime-test`（113）+ `make validate`（14）+ `make test`（268） | `git restore -- runtime/src/manifest-ledger.js runtime/src/profile-client.js` |
| 8 | Claude | `paths.js:44-49`、`mcp-mount.js:151-164` | B1：`ROOT_HINTS` 作为 `pathRoots` 传入；`endpointSignature` 纳入 `root_hint` | `make claude-test`（38），重点用例 5/8/10/11/25 | `git restore -- runtime/claude/src/paths.js runtime/claude/src/mcp-mount.js` |
| 9 | Claude | `mcp-mount.js:236-327/349-634` | B2/B3：`toServerConfig` 加 `transport→type` 映射；`buildMountPlan` 变薄映射层，补齐 `tools/providers/mergedProviderIds/declaredPath/cli/debug` | `make claude-test`（38），重点用例 5/6/7/8/9/25/26/27 | `git restore -- runtime/claude/src/mcp-mount.js` |
| 10 | Claude | `system-prompt.js:32-135`、`runtime.js:389-425` | B5：`composeSystemPrompt` 直用 `plan.systemPrompt`，`mount` 接 `loadSkillBodies` 与 `providerEnv`；**保留两个既有导出** | `make claude-test`（38），重点用例 1（`definition_version：v2.3` 与不含 `source:`） | `git restore -- runtime/claude/src/system-prompt.js runtime/claude/src/runtime.js` |
| 11 | Claude | `mcp-mount.js:683-721` | B4：`canUseTool` 加声明性键过滤（`require_source_uri`/`valid_from`/`measures`） | `make claude-test`（38），重点用例 14/15/23 | `git restore -- runtime/claude/src/mcp-mount.js` |
| 12 | Claude | `manifest-ledger.js:126-242`、`runtime-ledger.test.mjs:385`、`index.js:28-86` | B6：记录构造换 `buildLedgerRecord` 并改那 1 条断言；门面追加 SDK 再导出 | `make claude-test`（38）→ `make validate`/`make test`/`make runtime-test` 全量 | `git restore -- runtime/claude/src/manifest-ledger.js runtime/claude/test/runtime-ledger.test.mjs runtime/claude/src/index.js` |

补充规矩：

- 第 2 步刻意排在 SDK 之前：行为变化与结构变化分开做，出问题时能立刻判断「是口径变了还是接线错了」。
- 每一步改完先跑**该 Runtime 的** `*-test`，只有第 7、12 步才跑 `make validate` / `make test`（那两条要起 Python 与全仓，慢）。
- 任何一步红，先看是不是「计数掉下去」（门面漏了导出）而不是「断言不符」——两种红的处置完全不同。

## 五、风险（按「改坏后最难发现」降序）

| # | 风险 | 为什么会难发现 | 验证方法 |
| --- | --- | --- | --- |
| R1 | **env 收窄后子进程少了 PATH，真实部署里裸命令 ENOENT，而 113 条测试全绿** | 测试的 command 都是 `process.execPath` 或绝对路径，PATH 缺了也碰不到；生产上 `cepctl` 这类裸命令才会炸，且报错是 `spawn cepctl ENOENT`，会被误判成「Provider 没装」 | 第 2 步后手工跑一次 cli 通道的裸命令（临时把 `channel_config.command` 设成 `node`，确认它走 `process.execPath` 分支；再设成一个绝对路径脚本），并 `node -e` 打印子进程实际 env 的键名集合；另在 `mcp.js` 日志里打印 `Object.keys(env)` |
| R2 | **`CepApiError` 跨包 `instanceof` 不成立 → 403/404 的 Fail-Closed 退化成 failOpen 静默降级** | 现象是「CEP 拒绝授权，但运行时照样启动并给出结论」，比直接报错更难发现；且**现有用例没有覆盖 403-through-`apply`**（`cep-context.test.mjs` 只测 schema_version 与 failOpen=false） | 第 7 步后补一条临时用例：让桩返回 403 + `allow_continue:false`，断言 `apply` 抛错而不是注册占位段；确认 `error instanceof CepApiError`（来自 `cep-client.js`）为真 |
| R3 | **端点聚合/命名漂移导致工具被路由到另一个 server** | D5 之后指纹后缀的取值变了；如果映射层顺手「简化」了撞名消解，结果是两个组共用一个 server 名，工具取到错数据源**且没有任何报错** | 跑 `profile-mount.test.mjs:418-444`（用例 25）；再手工构造「两个 `provider_id` 清洗后同名、`root_hint` 不同」的 Profile，断言 `Object.keys(plan.servers).length === 2` 且各自 args 指向各自的脚本 |
| R4 | **MCP 连接引用计数语义变了：关一份把另一份掐死，或该关的没关** | 幽灵进程不会报错，只在 `ps` 里堆；被掐死的连接表现为「偶发取数失败」，重跑就好，极难复现 | `channels.test.mjs:428`（用例 4 只 spawn 一次）、`:804`（用例 18 关一份不掐死另一份）；第 4 步后跑 `make runtime-smoke`，结束后 `pgrep -fc fake-mcp` 必须为 0 |
| R5 | **`selectArguments` 的 `missing` 语义在 SDK 化后丢失** | 缺参从「本地清晰报错：缺少必填参数 measure」退化成「服务端返回 invalid arguments」，模型会把它当成「这个工具不好用」，人则去怀疑 Profile | `channels.test.mjs:682`（用例 14）；第 5 步后手工把 `constraints` 清空跑一次 mcp 通道，确认错误信息里点名了缺哪个参数 |
| R6 | **账本 `ts` 精度或时区在 SDK 与门面之间漂移** | 单条记录看不出问题；跨运行时的比对、按 `ts` 排序去重会失准，且只在审计对账时暴露 | `runtime/test/manifest-ledger.test.mjs:413-416`（逐字节相等 + 正则）；第 12 步后把 DSH 与 Claude 各写一条记录，比 `ts` 的字符长度与后缀 |
| R7 | **无 `root_hint` 的相对参数从「锚定」改成「靠 cwd 兜底」，换宿主 cwd 就炸** | 测试里 DSH 的 `cwd` 恰好是代码根，所以绿；一旦宿主用别的 cwd 起进程，症状是「MCP server 连上了但工具全空」或「脚本不存在」 | 第 2 步后：`channels.test.mjs:1088`（用例 26）必须绿；再手工把 `cwd` 改成 `/tmp` 跑一次同一用例，应**失败**（证明它真的依赖 cwd），据此在改造记录里写明「无 root_hint 的相对路径不再安全」 |
| R8 | **稳定段 / Skill 段顺序漂移（多 Skill 时）** | `spec-switch.test.mjs:787` 只校验「额外段必须带 `context:skill:` 前缀」，**不校验多 Skill 之间的顺序**；`injectSkills` 按 `providers[]` 声明序，`plan.skills` 按 `providerKey` 字典序，两序不同就会静默换位 | 构造含两个 Skill Provider 的 Profile（名字故意让字典序与声明序相反），断言注册顺序；记录两种顺序的差异，决定是否需要 SDK 保留声明序 |

## 附录 A：SDK 侧必须补齐的导出（与 sdk/cep-sdk-ts 的接口契约）

两个 Runtime 的门面靠这些符号才可能「只减不破」。

| 符号 | 所在模块 | 谁要用 | 现状（实测） |
| --- | --- | --- | --- |
| `buildMountPlan(profile, opts)` | `@cep/cep-sdk-ts`（`src/index.js`） | 两边 | **未就绪** |
| `fetchProfile(opts)` | `@cep/cep-sdk-ts` | 两边 | **未就绪** |
| `buildAllowlist(plan)` | `@cep/cep-sdk-ts` | 两边 | **未就绪** |
| `buildLedgerRecord(input)` | `@cep/cep-sdk-ts` | 两边 | **未就绪** |
| `checkDecoupled(runtime)` | `@cep/cep-sdk-ts` | Claude（DSH 无此函数） | **未就绪** |
| `loadSkillBodies(plan)` | `@cep/cep-sdk-ts` | 两边（D1 实现要点） | **未就绪** |
| `mergeToolArguments` | `src/arguments.js` | 两边 | 已就绪 |
| `mergeDefaultLayers` | `src/arguments.js` | DSH 门面 | 已就绪 |
| `filterArguments` | `src/arguments.js` | 两边 | 已就绪 |
| `canonicalJson` / `contentDigest` / `fingerprint8` / `sha256Hex` | `src/canonical.js` | 两边 | 已就绪 |
| `MountConfigError` / `ProfileSchemaError` / `ProfileUnavailableError` / `CepApiError` / `CepUnavailableError` / `McpChannelError` / `McpConfigError` / `McpTransportError` / `McpToolError` / `CliChannelError` / `CliConfigError` / `CliExecutionError` / `CliOutputError` | `src/errors.js` | 两边（同名 re-export 即可让 `instanceof` 继续成立） | 已就绪 |
| `isAbsoluteLike` / `looksLikePath` / `joinPath` / `anchorPath` / `anchorDeclaredPath` | `src/paths.js` | 两边 | 已就绪 |
| `normalizeStableSections` / `renderStableSections` / `renderToolBlock` / `renderToolSection` / `buildPrompt` | `src/prompt-builder.js` | 两边 | 已就绪 |
| MCP 执行器：`create` / `normalizeServerConfig` / `shutdownAll` / `activeConnectionCount`（+ 错误类） | `@cep/cep-sdk-ts/channels/mcp` | DSH | **目录为空，未就绪** |
| CLI 执行器：`create` / `expandTemplate` / `expandArgsTemplate` / `toInternalResult` / `resolveRoot`（+ 错误类） | `@cep/cep-sdk-ts/channels/cli` | DSH | **目录为空，未就绪** |

### A.3 需要 sdk-ts 明确回答的三个问题（影响第 11 步）

1. `filterArguments` 之外，是否提供「按已知声明性键名剔除」的辅助（Claude 的 `canUseTool` 拿不到 schema）？若没有，第 11 步只能在 Claude 侧硬编码 `require_source_uri` / `valid_from` / `measures` 三个键名。
2. `buildLedgerRecord` 的 `ts` 是否就是微秒 +08:00（D6）？若是，第 12 步只改断言；若不是，Claude 门面必须覆盖 `ts` 并重算 `hash`（`hash` 已排除 `ts`，覆盖是安全的）。
3. `buildMountPlan` 的 `skills[]` 是否保留 Profile `providers[]` 的声明顺序？这决定 R8 是否需要额外处理。

## 附录 B：行数与计数预估（wc -l 口径）

### B.1 runtime/src

| 文件 | 现在 | 目标 | 主要来源 |
| --- | --- | --- | --- |
| `index.js` | 1395 | 约 1230 | 删稳定段注册 21、Skill 注入 21、门禁与通道判定约 42、`buildToolDefinition` 约 26 |
| `profile-client.js` | 600 | 约 90 | ETag/304/离线三分支与磁盘缓存下沉 |
| `provider-client.js` | 586 | 约 230 | 通道缓存与默认参数合并下沉 |
| `channels/mcp.js` | 1186 | 约 330 | 连接生命周期 744 行下沉，`selectArguments` 改 wrapper |
| `channels/cli.js` | 477 | 约 250 | 执行器下沉，模板与错误类保留 |
| `channels/skill.js` | 332 | 约 70 | 正文读取与注入下沉 |
| `manifest-ledger.js` | 599 | 约 520 | 记录构造 96 行换 SDK |
| `scene-resolver.js` | 330 | 330 | 不动（契约未覆盖） |
| `capability.js` | 314 | 314 | 不动 |
| `cep-client.js` | 591 | 591 | 不动（SDK 未覆盖传输层） |
| 新增 `roots.js` + `sdk.js` | 0 | 约 70 | 去重与 SDK 入口 |
| **合计** | **6410** | **约 3995** | **−38%** |

### B.2 runtime/claude/src

| 文件 | 现在 | 目标 | 主要来源 |
| --- | --- | --- | --- |
| `runtime.js` | 775 | 约 700 | `mount` 接线改薄，`runTurn` 与消息模型不动 |
| `mcp-mount.js` | 721 | 约 260 | 端点签名与聚合下沉，保留形状映射与四层权限 |
| `system-prompt.js` | 135 | 约 80 | 提示词拼装下沉 |
| `manifest-ledger.js` | 299 | 约 230 | 记录构造换 SDK |
| `profile-client.js` | 577 | 约 90 | 与 DSH 同构，下沉 |
| `paths.js` | 143 | 约 120 | `ROOT_HINTS` 变 `pathRoots` |
| `index.js` | 86 | 约 95 | 追加 SDK 再导出 |
| **合计** | **2736** | **约 1575** | **−42%** |

### B.3 为什么不是 DECOMPOSITION 说的 79.6%

DECOMPOSITION 的 79.6% 是**逻辑**下沉率（可下沉行数 7276 / 9146），前提是「文件可以删」。
本轮不允许删文件（约束一），因此实际减下去的是**实现**，留下来的是**导出与形状**（约 1300 行门面）。两套数字不矛盾：

    逻辑下沉率    79.6%（口径不变，可直接引用）
    文件行数下降  runtime −38%、claude −42%，两端 9146 → 约 5570（−39%）

若 Lead 允许「改测试引用路径」或「把门面合并进一个 compatibility.js」，两端还能再降约 300~400 行；
但那要动既有测试文件的 import，超出本方案授权，需要在下一轮单独裁决。
