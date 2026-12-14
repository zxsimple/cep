# CEP SDK 核心契约（S0）

    文档状态：契约冻结（v1.2 基线）
    适用范围：cep-sdk-ts（S1）、cep-sdk-py（S2）与所有宿主适配器
    配套文件：mount-plan.schema.json、cases/*.json

## 0. 这份文档解决什么问题

同一批「消费 Profile」的逻辑现在被写了两遍（runtime/ 与 runtime/claude/ 各一份），接第三个宿主还要再写第三遍。这轮改造把宿主无关的部分抽成 SDK，宿主只写 100~200 行适配器。

但只要核心有 TS 与 Python 两份实现，就一定会有漂移：一侧改了合并顺序、另一侧没改，行为差异不会报错，只会得到「同一份配置在两个宿主里表现不同」这种最难查的问题。

因此本目录只做一件事：**把核心行为固化成语言无关的契约**。

    Profile（CEP 下发）
        │  buildMountPlan（纯函数）
        ▼
    MountPlan（本目录 schema 定义的中间表示）
        │  适配器翻译
        ▼
    宿主形状（DSH 的 ctx.tools.register / Claude 的 options.mcpServers / AgentScope 的 Toolkit）

两侧实现都跑同一批 cases/*.json，输出逐字段一致才算通过；任一侧改了逻辑不改契约，用例就会红。

**本目录不含可执行代码**，因此不影响 make validate（14）、make test（268）、make runtime-test（113）、make claude-test（40）这 421 条既有用例。

## 1. 共同约定

### 1.1 纯函数是硬约束

七个函数里，四个是**严格纯函数**：`buildMountPlan`、`mergeToolArguments`、`filterArguments`、`buildAllowlist`。场景解析的 `normalizeIntentRules`、`matchIntent`、`resolveScene`、`intentRulesOf` 同样是严格纯函数（会话记忆由调用方持有，见 3.9）。

- 不读盘、不联网、不读机器时钟、不读 process.env；
- 所有环境事实（根目录、Node 可执行文件、Provider 环境变量、宿主能力）都由参数显式传入；
- 同一份输入必须得到逐字节相同的输出。

为什么必须这么定：用例是「给定 input 算出 expect」的，只要函数里有一处环境依赖（例如用 process.execPath 解析裸名 node），两种语言就永远算不出同一份 expect，契约用例直接失效。

#### 三个「有条件」的函数（实测补充，2026-12-14）

| 函数 | 条件 | 说明 |
| --- | --- | --- |
| `fetchProfile` | 总是有副作用 | 网络与磁盘缓存。契约用例不覆盖它，由各自的测试用桩覆盖 |
| `checkDecoupled` | 总是有副作用 | 读运行时状态 |
| `buildLedgerRecord` | **注入 `manifestId` 与 `bundleId` 时才是纯的** | 缺省时会调 `newUlid(nowMs)` 生成标识，而 ULID 含 80 位随机段。同一份输入两次调用得到两个 `manifest_id`，`hash` 也随之不同 |

`buildLedgerRecord` 这条是实施中发现的：契约用例一律显式注入这两个 id，所以用例全绿，但「纯函数」的表述对缺省路径不成立。

**约定**：调用方必须自己提供 `manifestId` 与 `bundleId`（账本要能幂等重传，随机生成的 id 让重传变成新增一条）。SDK 保留缺省生成只是为了让演示脚本能跑，不是推荐用法。两个实现对随机段的取法不同，因此**不要用缺省路径做跨语言比对**。

### 1.2 规范化 JSON（canonical JSON）

指纹与摘要都基于规范化 JSON，定义如下（两侧必须逐字节一致）：

- 对象键按 Unicode 码点升序排列（等价于 JS 的 String 默认排序）；
- 无空白字符（分隔符是 , 与 :）；
- 字符串按 JSON 转义，非 ASCII 原样输出（中文不转义为 \uXXXX）；
- 整数值不带小数点（0 而不是 0.0），与 ECMAScript 的 JSON.stringify 一致；
- 数组保持原顺序。

参考实现（Python，仅示意）：

    import json
    def canonical_json(value):
        if isinstance(value, dict):
            return '{' + ','.join(
                json.dumps(k, ensure_ascii=False) + ':' + canonical_json(value[k])
                for k in sorted(value)
            ) + '}'
        if isinstance(value, list):
            return '[' + ','.join(canonical_json(item) for item in value) + ']'
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))

### 1.2.1 数字、排序与转义：跨语言必须对齐的四处（实测）

规范化 JSON 是两侧指纹与摘要的唯一算法。TS 侧用 `JSON.stringify` 的语义，Python 侧默认的 `json.dumps` **与它不等价**。以下四处是实测出来的差异，Python 实现必须逐条对齐，否则「同一份 Profile」在两种语言里算出两个指纹。

#### (1) 数字格式

| 值 | JS `JSON.stringify` | Python `json.dumps` 默认 | 必须输出 |
| --- | --- | --- | --- |
| `1e-7` | `1e-7` | `1e-07` | `1e-7` |
| `1e-6` | `0.000001` | `1e-06` | `0.000001` |
| `100.0` | `100` | `100.0` | `100` |
| `-0.0` | `0` | `-0.0` | `0` |
| `1e21` | `1e+21` | `1e+21` | `1e+21` |

三处不同：指数的前导零（Python 补两位）、整数值浮点的小数点（Python 保留 `.0`）、指数切换阈值（Python 在 1e16 就切，JS 要 1e21）。

规则以 ECMAScript 的 `Number::toString` 为准：k 为最短往返数字位数、n 为十进制指数，
- `k ≤ n ≤ 21`：输出数字后补 `n-k` 个零（即整数形态，无小数点）
- `0 < n ≤ 21`：前 n 位 + `.` + 剩余位
- `-6 < n ≤ 0`：`0.` + `-n` 个零 + 全部数字
- 其余：`d.ddd` + `e` + 符号 + `|n-1|`（指数不补零）
- `0`（含 `-0`）输出 `0`

整数与浮点统一走这条路径。超过 2^53 的整数按 JS 语义先转成浮点：`JSON.parse` 在 JS 里本来就会丢精度，Python 若保留精确值，两侧摘要必然不同。

#### (2) 键排序：按 UTF-16 码元，不是码点

JS 的 `Array.prototype.sort()` 按 **UTF-16 码元**比较，Python 的 `sorted()` 按 **Unicode 码点**比较。两者在 BMP 之外**完全相反**：

    输入 ["\uFFFD", "\u{1F600}", "\uE000"]
    JS     -> ["😀", "\uE000", "\uFFFD"]      即 1F600, E000, FFFD
    Python -> ["\uE000", "\uFFFD", "😀"]      即 E000, FFFD, 1F600

原因：U+1F600 的 UTF-16 表示是代理对 `D83D DE00`，首码元 `D83D` 小于 `E000`；而它的码点 `1F600` 大于 `E000`。

Python 实现必须把键编码成 UTF-16 码元序列再比较（`key.encode('utf-16-be')` 后按字节比较即可）。

这条在日常数据上不会触发——数据里没有 emoji 就永远看不出来。所以必须有一条契约用例专门锁它。

#### (3) 非 ASCII 原样输出

两侧都必须用「非 ASCII 原样」模式：TS 的 `JSON.stringify` 本来如此，Python 必须传 `ensure_ascii=False`。否则中文会变成 `\u4e2d\u6587`，摘要不同。

#### (4) 字符串转义

TS 的 `JSON.stringify` 与 Python `json.dumps` 在标准转义上一致（`"` `\` `\n` `\t` 等）。**不要**开启 Python 的 `ensure_ascii`，也**不要**用 `json.dumps` 的 `sort_keys`——它按码点排，见 (2)。

#### 验证方式

不能靠读代码确认这四条对齐了，要靠**差分测试**：同一批输入分别喂给 TS 与 Python，比对输出的 SHA-256 是否逐字节相同。输入必须包含上面这些边界值，以及随机的嵌套结构。

### 1.3 接入端点签名与指纹

「是不是同一个 MCP 服务」只看接入端点，签名对象固定为：

    { transport, command, args, url, env, root_hint }

其中 args 只保留字符串项，env 缺失按空对象。签名 = 上述对象的规范化 JSON 字符串；指纹 = SHA-256(签名) 的前 8 位小写十六进制。

**root_hint 必须参与签名**。它决定相对路径锚定在哪个根：同一段相对路径在两个根下是两份不同的脚本，把它排除在签名外会把两个进程静默合并成一个。

### 1.4 错误模型

核心只抛两类错误，类型名是契约的一部分（适配器据此决定 failOpen 还是整体失败）：

| 类型 | 含义 | 典型处置 |
| --- | --- | --- |
| MountConfigError | Profile 写法与本运行时约定对不上（缺 transport、缺 command、root_hint 不认识等） | 拒绝启动，不做降级：猜一个值会得到「能跑但取错数据」的配置 |
| TypeError | 调用方参数本身不合法（Profile 不是对象、账本缺 budget 等） | 编程错误，直接上抛 |

错误信息一律中文全角标点，必须说清「哪条配置、为什么、怎么办」，且不得把凭据写进信息。

**跨包识别契约（R2）**：宿主里已经存在自己的一套错误类，SDK 抛出的同类错误在那边 `instanceof` 不成立。只靠 `instanceof` 判定会让 403/404 的 Fail-Closed 退化成 failOpen——本该阻断的请求被当成网络抖动放过去，模型继续用错口径作答，且没有任何报错。

因此每个错误都暴露三个可读字段：

| 字段 | 含义 |
| --- | --- |
| `code` | 错误码，取 `ERROR_CODES` 词表（如 cep_api_error、cep_unavailable、mount_config_error） |
| `status` | 关联的 HTTP 状态码；不适用时为 null |
| `allowContinue` | false 表示必须停（配置错、版本不认识、CEP 明确拒绝）；true 表示可以继续（通道未接通、CEP 这次不可达、工具业务失败） |

判定必须按形态而不是按原型链，SDK 提供 `isCepApiError(err)` / `isCepUnavailableError(err)` / `shouldFailClosed(err)` / `classifyCepError(err)`。任一实现都应按同样顺序识别：类名、`code`、`status` 区间（4xx 业务拒绝、5xx 不可达）；`allowContinue` 为 true 时不算 Fail-Closed。

### 1.5 用例的断言语义（所有实现都必须照这个读）

- 每条用例含 id、description、input、expect 四个字段，id 全局唯一。
- **expect 是子集断言**：expect 里出现的每个字段都必须与实现输出深度相等；未出现的字段不参与比较。这样每条用例只锁它要证明的那部分，读者不必被上百个无关字段淹没。
- **expect 若含 error 键，表示期望抛错**：error.type 必须相等，error.messageIncludes 里的每个子串都必须出现在错误信息里（顺序不限）。
- **顶层 baseProfile 的合并规则是浅合并**：用例的 input.profile 与 baseProfile 按顶层键合并，同名字段整体替换；数组不递归合并（写了 tools 就是完整的 tools 数组，不是增量）。
- **每组用例顶层带 `target` 与 `howToRun`**：`target` 是这条用例要测的函数名，`howToRun` 说明怎么调用它。harness 必须按 `target` 分派，不要靠 group 名猜。

  当前映射：

  | group | target | 调用方式 |
  | --- | --- | --- |
  | prompt-assembly | buildMountPlan | `buildMountPlan(input.profile, input.options)` |
  | channel-dispatch | buildMountPlan | 同上 |
  | server-aggregation | buildMountPlan | 同上 |
  | argument-merge | mergeToolArguments | `mergeToolArguments(input.tool, input.callArgs, input.ctx)` |
  | argument-filter | filterArguments | `filterArguments(input.inputSchema, input.constraints)` |
  | allowlist | buildAllowlist | `buildAllowlist(input.plan)` |
  | strip-declarative | stripDeclarativeKeys | `stripDeclarativeKeys(input.constraints)` |
  | ledger-record | buildLedgerRecord | `buildLedgerRecord(input)` |
  | profile-validation | validateProfile | `validateProfile(input.profile, input.scene)`，成功返回 `{ok:true}` |

  为什么要显式声明而不是按 group 名推断：group 是「用例主题」，target 是「被测函数」，两者将来会分叉（例如新增一组测 `loadSkillBodies` 的用例，主题可能仍归在 prompt-assembly 下）。靠名字推断的 harness 会在那天静默跑错函数，而错跑出来的结果往往还是「通过」的——比直接报错难查得多。

- **用例级 `target` 覆盖组级 `target`**：个别用例的主题与探测函数不同（例如 argument-merge 组里那条断言 `plan.toolArguments` 的用例，它必须调 `buildMountPlan`），这类用例自带 `target` 字段，harness 必须以用例级为准。没有该字段时用组级。
- **`error` 键有两种含义，必须按形态区分**：账本记录本身就有顶层 `error` 字段（success 为 null、degraded 为对象）。因此「含 error 即抛错」只对下列形态成立——`error` 是对象且带 `messageIncludes`，或 expect 只有 `error` 一个键且 `error.type` 是错误类型名。账本的 error 是业务对象（code / kind / message），两种特征都不满足，按普通字段比对。
- **`expect.systemPromptContainsInOrder`**：字符串数组，要求按顺序出现在 `systemPrompt` 里。它不是 MountPlan 字段，用来锁「分段与整段顺序一致」。
- **`input.profile` 与 `input.profileDelta` 等价**：两者都是与 `baseProfile` 做顶层浅合并的增量。两种写法并存是历史原因，harness 两种都要认。
- 用例文件必须是合法 JSON，不能有注释（要同时被 Python 的 json 与 Node 的 JSON.parse 读取）。

## 2. MountPlan 字段速查

完整约束见 mount-plan.schema.json，这里只给「为什么要有」。

| 字段 | 类型 | 为什么要有 |
| --- | --- | --- |
| profileName | str | 账本、日志、并发挂载的键 |
| specVersion | str | 排障第一句是「跑的是哪版口径」 |
| specHash | str | 两次运行是否用了同一份配置的唯一判据 |
| systemPrompt | str | 宿主唯一需要的提示词产物，必须逐字节确定 |
| mcpServers | obj | 按接入端点聚合，避免同一服务起多个进程 |
| allowedTools | str[] | 默认拒绝的安全边界，只认 mcp__\<server\>__\<tool\> |
| skills | obj[] | 只注入正文、不可调用（做成工具永远调不到） |
| cliTools | obj[] | 命令行通道没有 MCP 工具名形态，单独登记 |
| toolArguments | obj | 场景恒定的必填参数（保留字面量 {task}） |
| deniedTools | str[] | 宿主自带高危工具，纵深防御的一层 |
| warnings | str[] | 不阻断但必须让人看见的情况（静默跳过最伤人） |
| debugEndpoint | str \| null | http 调试通道地址，不是主链路 |


### 1.6 空 expect 必须被拒绝（防假绿）

比对是子集语义：`expect` 里出现哪些键就比哪些。这意味着 `expect: {}` **永远匹配**——一条空 expect 的用例会恒 PASS，看起来是绿的，实际什么都没验证。

这是最廉价也最隐蔽的假绿：写错键名、复制粘贴漏改、忘记填期望，都会落到空 expect 上，而 harness 不会报错。

因此**所有实现的 harness 必须硬性拒绝空 expect**（退出码 2，指出是哪条用例），而不是跳过或放行。当前 `sdk/ts/scripts/run-cases.mjs` 已实现，`sdk/cep-sdk-py` 必须同样实现。

已加实测反证：临时注入一条 `expect: {}` 的用例，harness 报「空 expect 在子集比对下永远通过」并以退出码 2 退出；移除后回到 91 条全过、退出码 0。

## 3. 七个核心函数、三个适配器助手与四个场景解析函数

签名用伪代码描述，不绑定语言。所有 options 都是可选对象，缺省语义逐项写明。

### 3.1 fetchProfile

    fetchProfile(opts) -> Profile

**用途**：从 CEP 拉一份场景 Profile，并落本地缓存；离线时回落到缓存。

**输入**：

| 字段 | 说明 |
| --- | --- |
| cepBaseUrl | CEP 服务地址（不含路径） |
| scene | 场景名 |
| principal | 主体引用（如 sub:u-...@sf） |
| scopes | 授权范围清单 |
| cacheDir | 本地缓存目录（Profile 与元数据各一份） |
| etag | 上一次拿到的 ETag，用于条件请求 |
| fetchImpl | 可注入的 HTTP 实现（测试用） |
| now | 可注入的时钟（测试用） |
| logger | info / warn 日志门面 |

**输出**：Profile 对象（15 个顶层字段，见 §4 的样例），外加获取来源与缓存时刻。两者都必须能读到，且不得污染 Profile 本体（宿主会把它整份传给别人、也会整份序列化）。推荐形态：返回 Profile 对象本身，把 `source`（network / revalidated / offline_cache）、`fetchedAt`、`etag`、`stale`、`cachePath` 作为**不可枚举**属性挂上去——`fetchProfile(opts) -> Profile` 的字面签名成立，`JSON.stringify` 也不会把元信息写进 Profile。两种语言必须一致，否则 sdk-py 与 sdk/cep-sdk-ts 的调用方要写两套取法。

**失败情形**：

- CEP 不可达且无缓存：ProfileUnavailableError（可据此 failOpen 整体降级）；
- CEP 明确拒绝（403 / 404 / 422）：原样上抛，**不许用旧缓存冒充当前口径**；
- schema_version 不认识：ProfileSchemaError（拒绝启动，不猜字段含义）。

**为什么需要它**：ETag 条件请求与落盘缓存是「运行时零回源」的核心收益。CEP 挂了只要本地还有缓存 Profile，运行时照样按同一套口径启动。

### 3.2 buildMountPlan

    buildMountPlan(profile, opts) -> MountPlan

**用途**：核心中的核心。把 Profile 翻译成宿主无关的 MountPlan，并顺手拼好 systemPrompt。

**纯函数声明**：不 IO、不读盘、不联网、不读机器时钟、不读 process.env。所有环境事实必须通过 opts 传入。

**输入**：

| 字段 | 类型 | 缺省 | 说明 |
| --- | --- | --- | --- |
| pathRoots | obj | 未提供 | root_hint 到绝对目录的映射（如 {cep: /srv/cep}）。未提供时**不做路径锚定**（原样保留）；提供了但缺对应口令时抛 MountConfigError |
| nodeExecutable | str | 未提供 | 裸名 node / nodejs 的替换值（适配器传宿主自己的 Node）。未提供时原样保留 |
| providerEnv | obj | {} | 注入给 Provider 进程的环境变量（覆盖 channel_config.env 同名项，丢弃空串） |
| hostSupportsCli | bool | true | 为 false 时，每个 cli 工具产生「本宿主不可见」告警 |
| includeSectionSource | bool | false | 为 true 时稳定段标题追加「（来源 \<source\>）」。缺省关闭：来源标注会污染提示词前缀，破坏宿主缓存命中 |
| deniedTools | str[] | 固定清单 | 覆盖 deniedTools（宿主自带工具名不同时用） |

**输出**：MountPlan（见 §2 与 schema）。

**处理顺序（必须一致，否则用例对不上）**：

1. 按 Profile.tools 声明顺序逐条处理：
   - 非对象项跳过（字段校验是 Profile 校验层的事）；
   - name 为空 → 告警并跳过；
   - channel 缺失或空串时，**按 channel_config 的有无分两种**：
     · `channel_config` 存在且带合法 `transport` → 按 **mcp**（接入描述已经说明怎么接，不必再要 channel 标签）
     · `channel_config` 缺失或为空 → 按 **http**（没有任何接入描述，唯一确定可行的通路是经 CEP 代理取数）

     为什么必须分开，而不是统一成一种：这两种输入的**信息量不同**。前者有接入描述，能直接连；后者什么都没有，声称它是 mcp 只会得到一个「缺 transport」的错误——把一个「不知道」硬说成「知道，是 mcp」。

     也不能统一成 http：那会让「channel 忘了写但 channel_config 写全了」的 Profile 被无谓地绕回代理，白丢直连能力。
   - channel 不认识 → 告警并跳过（不猜成 mcp 去起进程）；
   - skill → 产出 skills 条目（name 与 path 都空抛 MountConfigError）；
   - cli → 产出 cliTools 条目（command 空抛 MountConfigError）；
   - http → 告警，不挂载、不进白名单；Profile 未给 `debug_fetch_endpoint` 时，channel 与 channel_config 双双缺失的旧工具会把 `debugEndpoint` 填成 `\/v1/providers/\<providerKey\>/read`（首条声明决定地址，保证确定性）；
   - mcp → 解析 providerKey，按接入端点签名分组。
2. 分组命名：基名 = 组内 Provider 名字典序最小者经 sanitizeServerName 清洗；基名冲突时按端点指纹字典序分配，先者保留基名，其余追加 __\<指纹\>（仍冲突再追加 _2、_3）。
3. mcpServers 按条目名升序写入；allowedTools 取全部 mcp 工具的 mcp__\<server\>__\<tool\> 并升序去重。
4. toolArguments 只收 mcp 与 cli 通道且合并后非空的默认参数（保留字面量 {task}）。
5. 补全 providers[] 上 channel=skill 的条目（Skill 不是工具，只能从 Provider 维度发现）。
6. 拼接 systemPrompt（稳定段 + 工具段，见 §3.2.1）。

**sanitizeServerName 规则**：去首尾空白；非 [A-Za-z0-9_-] 的字符每段替换成一个下划线；去首尾下划线；结果为空时回落 mcp\_\<SHA-256(原名) 前 8 位\>。

**providerKey 解析（三级回退）**：

1. tool.provider_id（非空）；
2. providers[] 里 channel 与 channel_config 端点签名都唯一匹配的那一条的 provider_id（多条取字典序最小）；
3. 都解析不到时造一个稳定名 endpoint\_\<端点指纹\>（不能放弃聚合，否则退回「一个工具一个进程」）。

#### 3.2.1 systemPrompt 的精确格式

稳定段（段间空行）：

    ## <section>
    <content 去首尾空白>

    ## <section2>
    ...

空内容段整段跳过；section 名为空回落 unnamed；includeSectionSource 为 true 且 source 非空时标题为 ## \<name\>（来源 \<source\>）。

工具段（与稳定段之间空一行）：

    ## 可用工具与口径
    只可使用下列工具；未列出的工具（含宿主自带的 Bash、Read、Write 等）对本场景一律不可用。

    - <name>（通道 <channel>）：<description 去首尾空白，空则「未提供说明」>
      measure：<非空字符串才输出>
      definition_version：<非空字符串才输出>
      valid_from：<非空字符串才输出>
      本场景还固化了这些口径版本，按问题涉及的指标取用：      ← 仅 measures 多于一条时输出
      - <measure> / <definition_version> / <valid_from>        ← 每项只拼非空字段
      回答用到的每个事实都必须带 source_uri，否则视为未取证。  ← 仅 require_source_uri 为 true
      接入点：<serverName>（MCP）                             ← 仅 mcp 工具

工具清单只列 channel 认识（mcp / skill / cli / http）且有 name 的工具，按声明顺序（不排序）。没有任何工具时，工具段回落为：

    ## 可用工具与口径
    本场景未声明任何工具：没有任何取数能力可用。不得假设存在工具，也不得以通用能力替代取数；缺少数据时必须说明缺少取数通道。

**为什么无工具也必须出段**：空串会让模型以为工具说明丢了，从而用通用能力替代取数，产出一份看起来正常、实际不可审计的结论。

**失败情形**：

| 情形 | 错误 | 必须包含的片段 |
| --- | --- | --- |
| channel_config.transport 缺失 | MountConfigError | transport |
| transport 不是 stdio / http | MountConfigError | stdio、http |
| transport=http 但 url 为空 | MountConfigError | url |
| transport=stdio 但 command 为空 | MountConfigError | command |
| root_hint 在 pathRoots 里没有对应根 | MountConfigError | root_hint、口令原文 |
| skill 的 name 与 path 都为空 | MountConfigError | skill |
| cli 的 command 为空 | MountConfigError | cli、command |
| profile 不是对象 | TypeError | Profile |

**为什么需要它**：它把「怎么接」与「去哪取数」彻底分开——本函数不发起任何取数请求、不持有任何 Provider 凭据，只产出接入方式。中间表示让核心稳定、适配器可替换；纯函数让两种语言能用同一批用例验证。

### 3.3 mergeToolArguments

    mergeToolArguments(tool, callArgs, ctx) -> args

**用途**：合并默认参数，并把 {task} 替换成本轮任务文本。

**输入**：

| 字段 | 说明 |
| --- | --- |
| tool | Profile 里的工具对象（读 channel_config.default_arguments 与 argument_defaults） |
| callArgs | 本轮调用方参数 |
| ctx.task | 本轮任务文本；缺失按空串 |
| ctx.warnings | 可选数组，告警往这里追加（返回值仍是 args，保持签名稳定） |

**合并优先级**（低 → 高）：

    channel_config.default_arguments  <  tool.argument_defaults  <  callArgs

为什么本轮参数最高：argument_defaults 是「本场景恒定」的缺省，不是强制；调用方显式给了值就说明这次不一样。
为什么 argument_defaults 高于 channel 默认：Spec 是业务裁决出来的场景事实，channel_config 是技术配置，冲突时以业务为准。

**{task} 替换**：

- 只处理默认参数的字符串值，替换所有出现处（split/join 语义）；
- ctx.task 为空时**保留字面量并往 ctx.warnings 追加一条告警**（"工具 X 的默认参数 Y 含 {task} 占位符，但本轮没有任务文本可替换，将原样发出。"）；
- 不替换成空串：空串会让检索变成全库扫描，比失败更难发现；
- 非字符串值（数字、布尔）原样保留，不做类型转换。

**失败情形**：不抛错（参数缺失是正常状态，缺失的必填项由宿主/服务端报）。

**为什么需要它**：没有这个合并，场景恒定的必填参数（本体查询的 domain）就没人补，工具在清单里看着可用、实际一个都调不动；不替换 {task} 会把字面量当检索词发出去，检索结果为空而没人会怀疑是占位符没展开。

### 3.4 filterArguments

    filterArguments(inputSchema, constraints) -> { args, dropped }

**用途**：把 Profile 固化的 constraints 按目标工具的 inputSchema 过滤成合法入参。

**为什么必须过滤**：constraints 混了三类键，而 MCP 的 inputSchema 是 additionalProperties:false，把后两类发过去会被判非法。这是第三方开发者实测卡住的第 4 个坑。

| 类别 | 例子 | 处理 |
| --- | --- | --- |
| 工具入参 | measure、definition_version、max_results、domain、query | 保留（properties 声明过才保留） |
| 场景级口径清单 | measures[] | 剔除（只留痕，不是参数） |
| 声明性约束 | require_source_uri、valid_from | 剔除（不许发给 server） |

**规则**：

- inputSchema 不是对象、或没有 properties 对象：不做裁剪（没有可比对的声明，裁剪等于猜），dropped 为空；
- properties 存在：只保留声明过的键，其余记入 dropped；
- 值为 null 也保留（可能表示显式置空），只有未声明的键才丢弃；
- dropped 按字典序升序输出（两种语言遍历顺序不同，排序是让结果可比较的最低成本做法）；
- 本函数**不补参**：query 这类必填参数由 mergeToolArguments 补，补参不是过滤的职责。

**输出**：{ args: 过滤后的参数对象, dropped: 被丢弃的键名数组 }。

**失败情形**：不抛错（inputSchema 缺失是正常状态）。

**为什么需要它**：把「场景约束」与「工具入参」混为一谈，开发者会在服务端拿到一个无法解释的「参数不合法」；SDK 替他解决掉，接新宿主时不用再踩一遍。

### 3.4.1 stripDeclarativeKeys

    stripDeclarativeKeys(constraints) -> { args, dropped }

**用途**：在没有 `inputSchema` 时，按已知声明性键名剔除，作为 D2 的兜底。

**为什么需要兜底**：主路径是 `filterArguments`（有 schema 时按 properties 裁剪更准）。但有些宿主拿不到 schema——例如 Claude 的 `canUseTool` 回调里没有 MCP 的 `inputSchema`（schema 在握手后由 SDK 自己持有，回调里没有）。那种情况下如果完全不过滤，`measures`、`valid_from` 会被当成入参发给服务端，而 inputSchema 是 `additionalProperties:false`，每次调用都会因「参数不合法」失败。

**规则**：

- 剔除已知声明性键：`require_source_uri`、`valid_from`、`measures`；
- **保留其余全部键**（含工具入参，也含不认识的键）：没有 schema 时不能猜哪个键是声明性约束，宁可让服务端报参数不合法，也不能悄悄少发一条约束；
- `dropped` 按字典序升序输出；
- constraints 不是对象时返回 `{args:{}, dropped:[]}`，不抛错。

**与 filterArguments 的分工**：有 schema 用 `filterArguments`（能发现未知键）；没有 schema 用本函数（只挡已知的声明性键）。两者不可互相替代——本函数不裁剪未知键，`filterArguments` 不依赖固定词表。

**输出**：`{ args, dropped }`。

**失败情形**：不抛错。

**为什么需要它**：MCP 的 `inputSchema` 是 `additionalProperties:false`，把声明性约束当参数发过去会被服务端判非法，而错误信息只说「参数不合法」。没有 schema 的宿主如果不给兜底，接上去就是一个每次调用都失败、却看不出原因的通道。

### 3.5 buildAllowlist

    buildAllowlist(plan) -> string[]

**用途**：从接入计划里取出可自动放行的工具名。

**规则**：

- 只保留 mcp__\<server\>__\<tool\> 形态（三段、段非空、字符集 [A-Za-z0-9_-]）；
- 去重并按字典序升序；
- 宿主自带工具（Bash、Read、TodoWrite）、skill / cli 通道的工具、形态不完整的名字一律丢弃；
- plan 为 null 或没有 allowedTools 时返回空数组（空白名单是合法状态）。

**失败情形**：不抛错。

**为什么需要它**：白名单是「默认拒绝」的落点。四层防御（tools 置空、deniedTools 显式排除、allowedTools 自动放行、canUseTool 兜底）里任何一层失效，剩下三层仍要能兜住；混进一个 Bash 就等于把只读分析助手变成了有 shell 的机器。

### 3.6 buildLedgerRecord

    buildLedgerRecord(input) -> record

**用途**：把一轮的事实写成 CEP 能直接认的账本记录（字段与线上 Manifest 逐字段一致）。

**输入**：

| 字段 | 说明 |
| --- | --- |
| profile | 校验过的 Profile（spec_version 与 budget 取自它） |
| scene | 场景名（缺省取 profile_name） |
| principal | 主体引用（缺省 unknown） |
| resolvedBy | user_explicit / intent_rules / agent_default（缺省 agent_default） |
| tools | 本轮实际接入的工具清单（name、constraints、authz） |
| mount | 接入计划摘要 {servers, mergedProviders, channels}，写进 decisions.mount |
| turns | 轮次统计 {messages, toolCalls, toolResults}，写进 decisions.turns |
| runtimeLabel | 宿主标签，写进 decisions.runtime |
| decisions | 额外决策留痕 |
| conflicts / dropped | 冲突与降级清单，原样落账 |
| outcome | success / degraded / blocked |
| error | 非 success 时必填的对象 |
| latency | {resolve, route, build} 毫秒 |
| usage | 用量或结果摘要（缺省 null） |
| manifestId / bundleId | 可选；未注入时由实现生成 ULID 风格标识（不属于契约用例范围） |
| nowMs | 毫秒时间戳（必填，时间必须由调用方注入） |

**输出字段**（顺序即落盘顺序）：

    manifest_id, bundle_id, spec_version, profile, principal_ref, resolved_by,
    preloaded[], tools_supplied[], decisions{}, conflicts[], dropped[],
    budget_declared{max_input, output_reserve, degrade_order[]},
    runtime_usage, latency_ms{resolve, route, build, total}, outcome, error, hash, ts

**规则**：

- preloaded 只收 section 名非空的稳定段，source 为空落成 null，reason 固定 stable；
- tools_supplied 只收 name 非空的工具，constraints / authz 非对象一律落成 {}；
- latency 各分项四舍五入到三位小数，total 取「三项取整后之和」再取整（避免四次独立取整自相矛盾）；
- ts 固定 +08:00 偏移（CEP 账本按 Asia/Shanghai 分目录；上海自 1991 年起不用夏令时，固定偏移与真实时区等价且不依赖宿主 tzdata）；精度到微秒（D6）：毫秒为零时**不写小数部分**（2026-12-08T18:42:00+08:00），非零时写六位微秒（2026-12-08T18:42:00.123000+08:00）——留 .000000 会让同一时刻有两种字符串写法，账本按 ts 排序时结果不稳定；
- **hash = "sha256:" + SHA-256(规范化 JSON(记录去掉 hash 与 ts)) 的十六进制**。排除 ts 与 hash：前者是落盘时刻，后者是摘要本身；把它们算进去会让同一份内容在不同时刻得到不同 hash，比对失去意义。

**失败情形**：

| 情形 | 错误 | 必须包含的片段 |
| --- | --- | --- |
| profile 不是对象 | TypeError | Profile |
| outcome 不是三值之一 | TypeError | success、degraded、blocked |
| 非 success 但 error 不是对象 | TypeError | 必须给出 error |
| 缺 budget.max_input / output_reserve | TypeError | budget |
| 缺 nowMs | TypeError | nowMs |

**为什么需要它**：运行时自持执行之后 CEP 不再参与每一轮，可追溯性只能靠本地账本；字段名必须与线上一致，否则服务端要为本地账本再写一套解析，那份解析迟早与线上漂移。

### 3.7 checkDecoupled

    checkDecoupled(runtime) -> report

**用途**：自检「挂载后不再回源」这条改造目标是否成立，产出可张贴的证据。

**输入**：运行时对象（读挂载状态、Profile、Profile 请求日志、工具约束）。推荐形态（适配器按此传，实现也必须容忍等价形状）：

    {
      mountState: null | { profile, mountCompletedAt },   // 毫秒时间戳或 ISO 字符串
      profileClient: { requestLog: [{ at }] }             // 每次上下文请求留一行，at 同上
    }

等价形状：`{ mount: { profile, mountedAt }, requestLog }` 或 `{ mounted: true, profile, mountCompletedAt, requests }`。自检读的是它们的共同语义，不要求适配器改自己的数据结构。

**输出**：

    {
      decoupled: bool,                 // 四项检查全真
      checks: [{ name, ok, detail }],  // 顺序固定
      requestCount: int                // 累计上下文请求次数
    }

四项检查（name 与顺序是契约的一部分）：

| name | 通过条件 | detail |
| --- | --- | --- |
| mounted | 已挂载 | 尚未挂载 / 挂载于 \<ISO 时间\> |
| spec_hash_present | Profile.spec_hash 是非空字符串 | 尚未挂载 / \<hash\> |
| no_context_refetch_after_mount | 挂载时刻之后的上下文请求数为 0 | 尚未挂载 / 挂载后新增上下文请求 N 次（允许 0 次） |
| constraints_localized | 每个工具都有非空 constraints | 尚未挂载 / 全部工具的约束已随 Profile 下发 / 约束为空的工具：a、b |

**失败情形**：不抛错（自检本身不能成为故障源）；未挂载时四项均 ok=false，detail 统一为「尚未挂载」。

**为什么需要它**：这是本轮改造唯一可张贴的证据。没有它，「零回源」就只是一句设计意图；有了它，任何一次回归都会在 CI 里变成一条红色断言。

### 3.8 适配器助手（三个）

不是核心函数：它们不改变 CEP 契约，只规定「宿主消费接入计划时必须怎么取数」。放进 SDK 的唯一理由是三个适配器各写了一遍、各踩过一次同样的坑；留在适配器里，接第四个宿主就要再写第四遍。

#### 3.8.1 isToolAllowed

    isToolAllowed(plan, toolName) -> { allowed, reason, bareName }

**用途**：白名单闸门。判定依据是 `MountPlan.allowedTools`（不是宿主自己的工具清单），且默认拒绝。

**输入**：

| 字段 | 说明 |
| --- | --- |
| plan | 接入计划；读 allowedTools 与 deniedTools。null 或非对象按空计划处理，不抛错。 |
| toolName | 宿主给出或被调用的工具名。全名 `mcp__<server>__<tool>` 与裸名 `<tool>` 都接受。 |

**判定顺序**（顺序即优先级）：

1. 空名（含全空白、非字符串）：`allowed=false`，reason 指向「宿主接线没给名字」；
2. `deniedTools`：条目的全名、裸名任一与入参同义即拒绝（**显式拒绝优先于白名单**）；
3. `allowedTools`：入参是可解析全名时要求**精确相等**（防止 `mcp__b__query` 借裸名蹭到 `mcp__a__query` 的放行）；入参是裸名时按条目裸名同义匹配（裸名没有 server 信息，只能这样配对）；
4. 都不在：默认拒绝。

**裸名推导**：取**最后一个** `__` 之后的部分。服务名可能自带 `__` 指纹（端点撞名时形如 `a_b__cafa3589`），按固定三段切分会把 `mcp__a_b__cafa3589__tool_b` 判成拆不开，而它正是「不同端点必须区分」的产物。

**输出**：`reason` 在放行时为空串；拒绝时必须是可操作文案——写清下一步该找谁、改什么。三串 reason 原文（逐字契约，全角标点；下面的 `A`、`B`、`C` 只是分支标签，不属于文案）：

    A 不在白名单：
    工具 <名称> 不在本场景的 Profile 工具清单里（MountPlan.allowedTools 白名单）：默认拒绝，不得调用。若这是必需的取数能力，应由 CEP 在 Profile 的 tools 里声明并重新下发，而不是由运行时临时放行。

    B deniedTools 命中：
    工具 <名称> 在 deniedTools 显式拒绝清单里：显式拒绝优先于白名单，不得调用。若确实需要，应由 CEP 在 Profile 的 deniedTools 里去掉它并重新下发，而不是由运行时临时放行。

    C 空名：
    工具名为空：无法判定是否在白名单内，按默认拒绝处理。这是宿主接线的问题（回调没有给出工具名），不是 Profile 的问题：先修宿主侧的取值来源，再谈放行。

**为什么 reason 必须可操作**：只说「不允许」的报错会让宿主侧的人去改适配器，而正确的处置是让 CEP 在 Profile 里声明这项能力。责任方写错的报错比没有报错更贵。

#### 3.8.2 toolArgumentView

    toolArgumentView(plan, toolName) -> { name, argument_defaults }

**用途**：把 `MountPlan.toolArguments`（已合并、按工具名索引的默认参数表）包成 `mergeToolArguments` 要的形状。

**规则**：

- `toolArguments` 以 Profile 原名（裸名）为键；入参的**全名与裸名都接受**，先查原名再查裸名；
- 工具不在表里返回 `{name: 裸名, argument_defaults: {}}`，**不抛错**——默认参数是可选的缺省，不是前提；
- `{task}` 字面量原样保留：替换发生在调用期（`mergeToolArguments`），计划与视图都只搬字面量；
- 返回默认参数的**拷贝**：调用方改写合并结果不得污染接入计划。

**为什么需要它**：三个适配器各写过一遍这个包装，写错的表现是「默认参数没生效」，而服务端只会回「参数不合法」，看不出根因。

#### 3.8.3 extractToolResultText

    extractToolResultText(value) -> string

**用途**：从宿主返回里取出真正的文本。必须同时认这几种实测形态：

| 形态 | 例子 | 结果 |
| --- | --- | --- |
| 字符串 | `"取数结果：..."` | 原样返回（不裁剪空白） |
| 块数组 | `[{type:'text', text:'A'}, {type:'image',...}, {type:'text', text:'B'}]` | 只取 type 为 text 的块，按顺序以换行拼接 → `"A\nB"` |
| 嵌套对象 | `{content:[...]}`、`{output:[...]}`、`{text:'...'}` | 依次读 text、content、output |
| 空值 | `null`、`undefined`、`[]`、`{}` | 空串 |
| 标量 | `0`、`false` | `"0"`、`"false"` |

**为什么不能 JSON.stringify 整个对象**：那样得到的是转义后的块结构（引号、type 字段），不是证据文本；模型引用它等于把「块结构」当成来源正文，账本与审计都对不上。

**为什么取不到时返回空串而不是抛错**：调用方要能区分「没内容」与「报错」——前者是事实（工具确实没返回），后者是故障。合成异常后，摘要与账本只能写成「不知道」。

### 3.9 场景解析（四个）

与 3.8 同属「不是核心函数，但每个宿主都会各写一遍」的那一类：它们不改变 CEP 契约，只规定「用 Profile 下发的意图规则在运行时侧判定场景」这件事必须怎么做。

**为什么必须下沉**：改造前每轮把任务文本发给 CEP 的 `/v1/context/resolve`，由服务端跑优先级链。这条链路有两个实测缺陷：

1. 多轮对话第三轮 `SCENE_UNRESOLVED`：任务「那改善建议呢，按 SOP 该怎么做」不含任何关键词，服务端 Fail Closed。可在人看来它仍属同一场景，只是没提业务名词；
2. 口径只能靠每轮任务文本命中指标名来倒推，第二轮 `definition_version` 静默丢失。

因此规则随 Profile 下发到本地，判据固定为**「命中即采用、零命中沿用上一次」**。下沉前只有 DSH 一个宿主有本地解析，Claude 与 AgentScope 用配置里固定的场景——那两个宿主上「多轮对话丢场景」的缺陷仍然存在。

**为什么状态必须外置**：最早的实现内部持有一个按会话记「上一次场景」的 Map。带状态的东西没法进契约用例，也没法跨语言比对：同一个输入在不同的调用序下会得到不同结论。现在 `resolveScene` 只算不记，上一次场景由 `lastScene` 入参传入；适配器自己保留那份会话记忆（一个 Map，几行代码），每次把 `lastScene` 取出来传进去、把结果里的 `scene` 存回去。

#### 3.9.1 规则形态

Profile 里编译后的规则长这样（字段名属于 Profile，不属于适配器）：

    { rule_id: 'rule_f923da3d3ce51e7f', keywords: ['时效', '转运', '延误', '滞留', '华南'],
      entities: ['华南区域', '转运中心', '干线'], score: 0.95, profile: 'timeliness-analysis' }

#### 3.9.2 normalizeIntentRules

    normalizeIntentRules(rules) -> { rules, skipped }

**用途**：丢掉形态不合法、无法参与匹配的条目。**不抛错**是刻意的：规则是配置资产，坏一条不该让整个场景不可用；但也不能静默——调用方拿到 `skipped` 计数就知道有几条被跳过。

| 输入 | 处置 |
| --- | --- |
| 非数组 | `{rules: [], skipped: 0}`（这不是「有条目被跳过」，而是「根本没有规则」） |
| 非对象条目（`null`、字符串、数字、数组） | 跳过，`skipped` 加一 |
| `profile` 非非空串（缺失、`null`、全空白） | 跳过，`skipped` 加一 |
| `keywords` 与 `entities` 各做：只留字符串 → `trim` → 去空串 | 两者都为空时跳过，`skipped` 加一 |
| `rule_id` 非空串 | 用 `rule_id`；否则**回落成 `profile` 名**（空串不是标识，写进账本等于没写） |
| `score` 是有限数 | 原样保留；否则取 `0` |

**布尔不是数字**：TS 的 `Number.isFinite(true)` 为假，而 Python 的 `bool` 是 `int` 子类、`math.isfinite(True)` 为真。Python 实现必须显式排除布尔，否则同一份规则在两侧算出不同得分。

**输出**：`rules` 里的每条是 `{ruleId, profile, keywords, entities, score}`。键名以 TS 侧为准（驼峰），Python 内部同样用驼峰字典——两侧的规范化 JSON 必须逐字节相同，不做蛇形转换。

#### 3.9.3 matchIntent

    matchIntent(task, rules) -> 候选 | null

**用途**：对一段任务文本做一次纯匹配（无状态、无副作用）。入参直接收 Profile 下发的规则**原文**，内部先归一化再匹配：调用方不需要先调一次 `normalizeIntentRules`，少了「忘了归一化」这类错。

**匹配口径是子串包含**，不是分词：关键词与实体都是中文词，中文之间没有词边界；用正则或分词只会引入不可复现的差异。子串包含在审计时能对着原文逐字核对，这是这套规则唯一需要的性质。

**候选形态**：

    { scene, ruleId, score, keywords, entities, hits, order }

`keywords` 与 `entities` 是**命中的词**（保持规则里的声明顺序），`hits` 是两者数量之和，`order` 是**归一化后**的下标（被跳过的坏规则不占位）。

**择优顺序**（顺序即优先级）：

1. `hits` 多者胜；
2. 命中**关键词**多者胜（关键词比实体更能说明「这句话在讲哪类业务」）；
3. `score` 大者胜（Profile 编译期给出的先验）；
4. 声明更早者胜（兜底：两条规则完全同分时，每次都必须给出同一个结论，否则同一个会话里同一句话可能落到不同场景）。

**零命中返回 `null`**，不是「一个空候选」：调用方要能区分「没有规则适用」与「规则适用但没词」，前者必须走记忆兜底，后者是配置错。

| 输入 | 结果 |
| --- | --- |
| 空任务 / 全空白任务 | `null` |
| 规则非数组 / 空数组 | `null` |
| 命中总数 0 | 不算候选（继续看下一条） |

#### 3.9.4 resolveScene

    resolveScene({ task, rules, lastScene, defaultScene }) -> 解析结果
    lastScene 与 defaultScene 可省略或为空

**用途**：带记忆与默认场景的解析。**纯函数**：不读盘、不联网、不读时钟，同一份输入两次调用必须得到逐字段相同的结果。

**四种结局**（顺序即优先级）：

| # | 条件 | reason | resolvedBy | scene |
| --- | --- | --- | --- | --- |
| 1 | 命中意图规则 | `intent_rules` | `intent_rules` | 规则声明的 `profile` |
| 2 | 未命中，但有 `lastScene` | `memory` | `agent_default` | `lastScene` |
| 3 | 未命中、无记忆，但有 `defaultScene` | `configured` | `agent_default` | `defaultScene` |
| 4 | 三者都没有 | 抛 `SceneUnresolvedError` | —— | —— |

`resolvedBy` 与账本的 `resolved_by` 词表对齐：命中规则是 `intent_rules`，其余两种在语义上属 L2「Agent 默认场景」，不是用户显式选择。

**输出**：`{scene, matched, ruleId, keywords, entities, reason, resolvedBy}`。`matched` 只在结局 1 为 `true`；未命中时 `ruleId` 为 `null`、两个词表为空数组。

**入参归一化**：`lastScene` 与 `defaultScene` 先 `trim`，全空白与非字符串按「没有」处理——适配器可能把空串存进记忆，若原样回落到空场景，返回的 `scene` 就是个空名字，落账时才炸。

**适配器的记法**：把结果里的 `scene` **原样存回**会话记忆即可，不要只在 `reason` 为 `configured` 时存。原因：结局 3 也会写记忆，因此第二轮的 `reason` 会从 `configured` 变成 `memory`——少记这一次，多轮对话里 `reason` 的序列就与改动前的服务端口径对不上。

#### 3.9.5 intentRulesOf

    intentRulesOf(profile) -> 规则数组

**用途**：唯一一处「知道 Profile 字段叫 `intent_rules`」的读取点。适配器只认这个入口，Profile 改字段名时不必在三个宿主里各找一遍——这是「适配器里不许出现 Profile 字段名」这条硬判据的落点。

**返回**：规则原文的**浅拷贝**（调用方排序或改写不得污染 Profile 对象）。`profile` 为 `null`、非对象、没有该字段、或该字段不是数组时一律返回空数组——**零规则是合法状态**（还没配场景解析），不是错误。

#### 3.9.6 SceneUnresolvedError

    SceneUnresolvedError(task, availableScenes) -> Error
    name = 'SceneUnresolvedError', code = 'SCENE_UNRESOLVED', allowContinue = false

`code` 与服务端的 `SCENE_UNRESOLVED` 对齐：调用方按错误码分支时不必区分「服务端拒绝」与「本地拒绝」，两者的处置都是回问用户。除 `code` 外还带 `availableScenes`（去重、保持声明顺序）与 `task`（原文，便于落账）。

**错误文案**（逐字契约，全角标点）：

    本地场景解析失败：任务「<任务截断>」没有命中任何意图规则的关键词或实体，且本会话还没有成功解析过的场景。<hint>请在任务里带上场景关键词，或在配置里用 sceneHint 显式指定场景。

    hint 二选一：
      没有规则：当前 Profile 没有声明任何意图规则，因此没有可选场景。
      有规则  ：可选场景：<场景名以「、」连接>。

**任务截断**：任务文本先 `trim`；空任务写成「（空任务）」；超过 40 个字符时截断并加省略号「…」。长度按 **Unicode 码点**计（TS 用 `Array.from`，Python 用切片），与语言无关。按 UTF-16 码元切会让含 emoji 的任务在两种语言里截出不同前缀，「两侧错误文案逐字节相同」这条契约就断了。

## 4. 用例目录与覆盖矩阵

    sdk/spec/
      mount-plan.schema.json   MountPlan 的 JSON Schema（本目录唯一的结构真相）
      API.md                   本文档
      cases/
        prompt-assembly.json       15 条
        channel-dispatch.json      23 条
        server-aggregation.json     9 条
        argument-merge.json        10 条
        argument-filter.json       10 条
        strip-declarative.json      3 条
        allowlist.json              7 条
        ledger-record.json         12 条
        profile-validation.json     5 条
        shared-helpers.json        26 条
        scene-resolution.json      40 条

合计 11 组、160 条用例。

统计口径：以 `make sdk-cases`（TS 侧 harness）与 `make sdk-py-cases`（Python 侧 harness）实际输出的「总计：通过 N」为准；两侧必须读到同一批文件、得到同一个 N。用例数只增不减：新增能力先加用例，再改实现。

### 4.1 边界覆盖（每一条都是踩过的坑）

| 边界 | 用例 id |
| --- | --- |
| channel 与 channel_config 双双缺失时按 http 走代理（旧 Profile） | channel-dispatch / channel-and-config-both-missing-falls-back-to-http |
| 没有 inputSchema 时按已知声明性键名剔除，未知键保留 | strip-declarative / 全部 3 条 |
| 同一 provider 三个工具只产生一个 mcpServers 条目 | server-aggregation / three-tools-one-server |
| 不同端点不得合并 | server-aggregation / different-endpoints-two-servers |
| 仅 root_hint 不同也算不同端点 | server-aggregation / root-hint-participates-in-signature |
| 清洗后同名的不同端点必须加指纹后缀 | server-aggregation / sanitized-name-collision-gets-fingerprint |
| 合并后条目名取 Provider 名字典序最小 | server-aggregation / merged-name-is-lexicographic-min |
| 工具顺序不影响计划 | server-aggregation / tool-order-does-not-change-plan |
| 旧 Profile 无 providers 时的稳定回落名 | server-aggregation / provider-unresolved-endpoint-name |
| 只出现在 providers 上的 skill 也要补全 | server-aggregation / provider-only-skill-completed |
| 白名单前缀与 server 名逐字对应 | server-aggregation / allowed-tools-carry-server-name |
| constraints 里的 measures / require_source_uri / valid_from 不得进工具入参 | argument-filter / metric-three-kinds-filtered、search-kb-filters、ontology-domain-kept |
| 未声明键丢弃并按字典序记录 | argument-filter / unknown-argument-dropped、dropped-sorted |
| 本轮参数优先于默认参数 | argument-merge / caller-wins-over-default |
| channel 默认 < argument_defaults | argument-merge / argument-defaults-win-over-channel-defaults |
| {task} 整值与内嵌替换 | argument-merge / task-placeholder-replaced、task-placeholder-embedded |
| 任务文本为空时保留原样并告警 | argument-merge / task-empty-keeps-literal-and-warns、task-missing-from-ctx |
| plan.toolArguments 保留 {task} 字面量 | argument-merge / plan-tool-arguments-keep-task-placeholder |
| channel=skill 的工具不出现在 allowedTools | channel-dispatch / skill-basic、allowlist / skill-and-cli-never-listed |
| channel=cli 在只认 MCP 白名单的宿主里告警 | channel-dispatch / cli-on-mcp-only-host-warns |
| channel=http 只登记调试地址 | channel-dispatch / http-debug-channel、http-debug-endpoint-null |
| 稳定段拼接顺序与 Profile 一致 | prompt-assembly / stable-order-as-declared |
| 无工具时 systemPrompt 仍要有明确说明 | prompt-assembly / no-tools-still-explicit、no-stable-sections-no-tools |
| 口径常量与 require_source_uri 出现在 prompt | prompt-assembly / tool-list-and-constraints |
| 多口径清单只在多于一条时展开 | prompt-assembly / multi-measure-list、single-measure-not-listed |
| 账本字段与摘要计算 | ledger-record / 全部 12 条（含 hash 排除 ts、非 success 必须带 error、缺 budget 拒绝） |
| 白名单闸门同时认全名与裸名 | shared-helpers / full-name-allowed、bare-name-allowed |
| 全名要求精确命中，不得借裸名蹭别的 server | shared-helpers / full-name-on-other-server-denied |
| 显式拒绝优先于白名单，且全名与裸名同义匹配 | shared-helpers / denied-tools-win-over-allowed、denied-full-name-matches-bare-call |
| 不在白名单时默认拒绝，责任方指向 CEP 改 Profile | shared-helpers / not-listed-denied-with-actionable-reason、empty-plan-denied、null-plan-denied |
| 服务名自带 __ 指纹时裸名取最后一段 | shared-helpers / collided-server-name-bare-is-last-segment |
| 默认参数视图全名/裸名一致、缺表不抛错、保留 {task} | shared-helpers / argument-view-full-name、argument-view-bare-name、argument-view-missing-tool、argument-view-empty-plan、argument-view-null-plan、argument-view-keeps-task-placeholder |
| 工具结果只取 text 块，不得序列化块结构 | shared-helpers / text-single-block、text-multi-block-joined、text-mixed-non-text-blocks、text-non-text-only-blocks |
| 嵌套 content / output 与 DSH 的 {text} 都能取到 | shared-helpers / text-nested-content-blocks、text-nested-output-blocks、text-dsh-text-field |
| 无内容时返回空串，与报错区分 | shared-helpers / text-null、text-empty-array |
| 关键词与实体按子串包含判定，hits 为两者之和 | scene-resolution / match-keyword-substring、match-entity-substring、match-keywords-and-entities-accumulate |
| 零命中返回 null，解析时走记忆或配置场景 | scene-resolution / match-zero-hit-is-null、resolve-zero-hit-keeps-memory、resolve-zero-hit-uses-configured-scene |
| 同分时按声明顺序取更早的那条（比较函数方向） | scene-resolution / match-tie-takes-earlier-declaration |
| hits 多者胜，即使 score 更低 | scene-resolution / match-hits-win-over-score |
| 关键词命中数做次级排序键 | scene-resolution / match-keyword-count-breaks-hits-tie |
| score 只在 hits 与关键词数都相同时才决定胜负 | scene-resolution / match-score-breaks-tie |
| 空任务 / 空白任务 / 空规则 / 非数组规则一律返回 null（不抛错） | scene-resolution / match-empty-task-is-null、match-blank-task-is-null、match-empty-rules-is-null、match-non-array-rules-is-null |
| 规则归一化：非对象、profile 空、两个词表都空都计入 skipped | scene-resolution / normalize-skips-malformed-entries、normalize-skips-empty-profile、normalize-skips-empty-word-lists |
| rule_id 缺失或为空串时回落成 profile 名 | scene-resolution / normalize-rule-id-falls-back-to-profile、normalize-rule-id-empty-string-falls-back |
| score 非有限数取 0（含布尔与字符串） | scene-resolution / normalize-score-non-finite-defaults-zero |
| 词表与 profile 两侧空白要被裁掉 | scene-resolution / normalize-trims-words-and-profile |
| 四种结局：intent_rules / memory / configured / 抛错 | scene-resolution / resolve-hit-uses-intent-rules、resolve-zero-hit-keeps-memory、resolve-zero-hit-uses-configured-scene、resolve-unresolved-throws |
| 抛错时错误类型、code 与文案（含 40 码点截断与可选场景清单） | scene-resolution / resolve-unresolved-throws、resolve-unresolved-lists-all-scenes、resolve-unresolved-without-rules-says-so、resolve-unresolved-truncates-task、resolve-unresolved-empty-task |
| 记忆优先于配置场景，空白 lastScene 视为没有记忆 | scene-resolution / resolve-memory-beats-configured、resolve-blank-last-scene-ignored |
| 从 Profile 取规则：缺字段、非对象、字段非数组都返回空数组 | scene-resolution / intent-rules-of-profile、intent-rules-of-null-profile、intent-rules-of-non-object-profile、intent-rules-of-missing-field、intent-rules-of-non-array-field |

### 4.2 用例不覆盖什么

凡是需要网络、读盘、读时钟、随机数的行为都不进契约用例，留给各语言自己的测试：

- ETag 条件请求、304 复用、离线回落（fetchProfile 的具体传输）；
- Skill 文件是否存在（findMissingAssets 一类的适配器侧校验）；
- ULID 生成（用例一律注入 manifestId / bundleId）；
- 真实 MCP 进程握手与工具调用（S2 起真实 mcp-server 验证）；
- **会话记忆本身**：契约用例只能断言纯函数（`resolveScene` 收到 `lastScene` 时怎么算），断不了适配器有没有真的把 `scene` 存回去。这条由两侧的 IO 测试用「命中 → 记忆 → 记忆」三轮对话覆盖（`sdk/ts/test/scene.test.mjs`、`sdk/cep-sdk-py/tests/test_scene.py`）。

## 5. 适配器实现清单

一个宿主适配器应该只有这些代码（目标 100~200 行）：

1. 从自身文件位置推导代码根，调用 fetchProfile 拿到 Profile；
2. 调用 buildMountPlan(profile, {pathRoots, nodeExecutable, providerEnv, hostSupportsCli})；
3. 把 plan.systemPrompt 塞进宿主的系统提示位；
4. 把 plan.mcpServers 翻译成宿主的 MCP 配置（DSH 的 ctx.tools.register / Claude 的 options.mcpServers / AgentScope 的 Toolkit）；
5. 把 plan.skills 的正文注入稳定段（读盘、去 frontmatter 是适配器的事）；
6. 把 plan.cliTools 交给命令行执行器（不支持的宿主按 warnings 播报）；
7. 用 plan.allowedTools 与 plan.deniedTools 生成权限选项（默认拒绝），判定交给 isToolAllowed；
8. 每次工具调用前用 toolArgumentView 取默认参数视图、用 mergeToolArguments 合并、用 filterArguments 按 inputSchema 过滤；
9. 工具结果一律用 extractToolResultText 取文本（不要自己遍历 content 数组）；
10. 每轮结束用 buildLedgerRecord 落账，定期批量回传；
11. 自检时调用 checkDecoupled 并张贴证据；
12. 每轮用 intentRulesOf(profile) 取规则、用会话记忆里的场景作为 lastScene 调 resolveScene，再把结果里的 scene 存回记忆（见 3.9.4 的记法）。

超过 200 行说明核心缺能力：应该往 SDK 里加，不是往适配器里堆。三个适配器实测的超标部分正是最后收进 SDK 的三件事（白名单、参数视图、结果取文本）。

## 6. 版本与兼容

- Profile.schema_version 的兼容判断在 fetchProfile 里，不在本契约里；本契约只认 schema_version = 1。
- MountPlan 字段改名、错误类型改名、用例 expect 语义变更都属于破坏性变更，必须同时改 TS 与 Python 两侧并升 specVersion。
- 新增字段一律先加用例、再改实现：没有用例的字段等于没有契约。
