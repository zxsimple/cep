# CEP SDK 接入指南 —— 七步接上一个新宿主

[English](ADAPTER_GUIDE.md) | **中文**

本文是 [README.zh-CN.md](README.zh-CN.md) 的操作版。读它之前请先看过那份文档的 §2（中间表示）；读完这七步，你手上会有一个真的接上了的宿主。每一步的结尾都有一个你能跑、能看的东西，全文没有一处要求你「相信描述」。

凡是出现代码的地方，两种实现都给：`sdk/cep-sdk-ts`（Node）与 `sdk/cep-sdk-py`（Python）。两者接口同形，只是 `camelCase` 与 `snake_case` 的区别，挑你的宿主会说的那种，另一种跳过即可。

最终产出：一个 450~600 行非注释的适配器。它能拉 Profile、编译计划、翻译成本宿主原生配置、注入提示词、在工具调用处做闸门与改写、写账本记录，并能证明挂载之后它没有再回源。

> 全文引用的中文都是 SDK 的真实输出（错误文案与拒绝理由属于契约的一部分），逐字照抄，不是解释。

## 0. 动手之前：你的宿主到底提供了什么

六种能力决定了你要写多少代码，其中两种决定了某些代码是否可能。写之前先逐条对照。

| 能力 | 为什么它决定设计 | 缺了怎么办 |
| --- | --- | --- |
| MCP 客户端支持 | 计划的 `mcpServers` 是主载荷；没有 MCP 的宿主需要进程内桥或走 CLI 通道 | 在你补上之前没有 MCP 工具可用——SDK 的通道执行器（README §5.4）会讲协议，但宿主仍得有个办法把结果注册成可调用工具 |
| system prompt 注入点 | Profile 的大部分是给模型读的文本：稳定段加工具契约 | 接不上——模型不会知道口径定义 |
| 提示词分段注册 | 决定你消费 `stableSections[]` 还是 `systemPrompt` | 用 `systemPrompt`；什么都不丢，只丢前缀缓存复用 |
| 工具白名单／权限钩子 | 计划的 `allowedTools` 是默认拒绝；没有钩子，宿主自带的 Bash／Write 就仍然可达 | 适配器干脆不要注册这些工具——然后用告警大声说出来 |
| 工具调用拦截点 | 默认参数与声明性键过滤必须在每次调用时发生 | 只能在注册时把每个工具包一层 |
| 可追加审计记录的文件 | 账本必须先落本地、后回传 | 原型阶段用内存队列可以接受；生产不接受 |

现存三个宿主是三种不同形态。先在下表里找到你的那种——它决定七步里哪一步最贵。

| 宿主形态 | 例子 | 你要付的代价 | 工作量集中在哪里 |
| --- | --- | --- | --- |
| 带上下文对象的插件 | DSH（`ctx.tools.register`、`ctx.systemPrompt.section`、`agent.ctx.tools.restrict`） | 最低：分段提示词、工具注册、白名单都有原生落点 | 账本与通道执行 |
| 带 options 对象的 SDK | Claude Agent SDK（`options.mcpServers`、`options.allowedTools`、`options.canUseTool`） | 中：一个 `canUseTool` 回调同时承载闸门、过滤与默认参数 | 权限模型，因为四层防御必须彼此一致 |
| 自己装配 Toolkit | AgentScope（`MCPClient`、`Toolkit`、`ToolMiddlewareBase`） | 最高：没有「只接工具」的运行时形态，你得自己造 agent；schema 校验发生在中间件之前 | MCP 配置翻译与入参中间件 |

## 1. 第一步 —— 拉 Profile

```js
// @cep/cep-sdk-ts
import { fetchProfile } from '../sdk/cep-sdk-ts/index.js'

const profile = await fetchProfile({
  cepBaseUrl: 'http://127.0.0.1:8010',
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  scopes: ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
  cacheDir: '/var/lib/cep/profile-cache'
})
console.log(profile.source, profile.etag, profile.stale)   // network | revalidated | offline_cache
```

```python
# cep-sdk-py — synchronous, unlike the Node version which returns a Promise
import cep_sdk_py as sdk

profile = sdk.fetch_profile({
    'cepBaseUrl': 'http://127.0.0.1:8010',
    'scene': 'timeliness-analysis',
    'principal': 'sub:u-chenxf@sf',
    'scopes': ['cep.read', 'cep.profile.read', 'metric.read', 'ontology.read', 'rag.read'],
    'cacheDir': '/var/lib/cep/profile-cache',
})
print(profile.source, profile.etag, profile.stale)   # network | revalidated | offline_cache
```

两种实现只有一处差别：Node 的 `fetchProfile` 是 `async`，Python 的是同步（它自己驱动 HTTP 客户端）。元信息属性名完全一致（`source`、`etag`、`stale`、`fetchedAt`／`fetched_at`），所以读它们的适配器代码不会分叉。

| 选项 | 必填 | 是什么 | 传错会怎样 |
| --- | --- | --- | --- |
| `cepBaseUrl` | 是 | CEP 源地址，不含路径 | 尾部斜杠会被去掉；在这里带上路径会得到一个 404，看起来像「场景不存在」 |
| `scene` | 是 | 场景名 | 空名直接抛 `TypeError`——没有默认场景 |
| `principal` | 事实必填 | 主体引用，走 `X-CEP-Principal` 头 | 没有它 CEP 回 401，且不授予任何能力域 |
| `scopes` | 事实必填 | 能力域清单，走 `X-CEP-Scopes` 头 | 一个都没有时 CEP 回 403 `no_scope_granted`——零能力域的主体连「这个场景用了哪些来源」都不该知道 |
| `cacheDir` | 否 | Profile 与其元信息的缓存目录 | 没有它就没有离线兜底，每次启动都要网络 |
| `etag` | 否 | 上一次的 ETag | 不传就用缓存里的 ETag；只有你在别处另行持久化 ETag 时才需要传 |
| `fetchImpl`／`now`／`logger` | 否 | 测试与自带 HTTP 栈的宿主的注入点 | — |

三类失败，其中只有两类可以降级：

| 情形 | 错误 | 你必须怎么做 |
| --- | --- | --- |
| CEP 不可达、本地有缓存 | 不抛错——返回缓存 Profile，`source: 'offline_cache'`、`stale` 为真 | 继续跑；把缓存时刻打出来，免得有人以为这是当前口径 |
| CEP 不可达、本地无缓存 | `ProfileUnavailableError` | 唯一可以论证 failOpen 的情形 |
| CEP 明确拒绝（403／404／422） | 原样上抛 | 直接上抛——此时用旧缓存等于拿过期口径冒充当前口径 |
| `schema_version` 不认识 | `ProfileSchemaError` | 拒绝启动；不要猜字段含义 |
| 回 304 但本地无缓存 | `ProfileUnavailableError` | 清缓存目录后重试；这次条件请求没有东西可校验 |

元信息（`source`、`etag`、`fetchedAt`、`stale`、`cachePath`）以**不可枚举**属性挂在返回对象上。实测：`JSON.stringify(profile)` 里不含 `revalidated`。这很重要，因为宿主一天到晚在序列化 Profile——写进提示词、写进日志、写进账本——元信息不能跟着跑。

## 2. 第二步 —— 编译接入计划

```js
const plan = buildMountPlan(profile, {
  pathRoots: { cep: process.cwd(), cep_code: process.cwd() },  // your layout, not ours
  nodeExecutable: process.execPath,                            // because the host knows its Node
  providerEnv: { CEP_BASE_URL: 'http://127.0.0.1:8010' },
  hostSupportsCli: false,                                      // true only if you can execute commands
  includeSectionSource: false                                  // true would pollute the prompt prefix
})
```

```python
plan = sdk.build_mount_plan(profile, {
    'pathRoots': paths.ROOT_HINTS,
    'nodeExecutable': sys.executable,
    'providerEnv': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
    'hostSupportsCli': False,
    'includeSectionSource': False,
})
```

| 选项 | 缺省 | 含义 | 为什么它是参数而不是全局 |
| --- | --- | --- | --- |
| `pathRoots` | 不提供则**不做锚定** | 把 `root_hint` 口令映射成绝对目录 | 只有宿主知道自己的目录布局；同一个口令在不同宿主下指向不同目录 |
| `nodeExecutable` | 不提供则原样保留 | 裸名 `node`／`nodejs` 的替换值 | 只有宿主知道它的子进程该用哪个 Node；SDK 不许读 `process.execPath` |
| `providerEnv` | `{}` | 给 Provider 子进程的额外环境变量；覆盖 `channel_config.env` 同名项，空串丢弃 | Provider 端点因部署而异，而 D3 又不允许它变成宿主环境的副本 |
| `hostSupportsCli` | `true` | 为 `false` 时每个 `cli` 工具产出一条「本宿主不可见」告警 | 这是**你的**宿主的事实，不是 CEP 的事实 |
| `includeSectionSource` | `false` | 稳定段标题后追加 `（来源 <source>）` | 默认关闭是因为来源标注会改变提示词前缀、破坏宿主侧前缀缓存复用；只在排障时打开 |
| `deniedTools` | 宿主自带工具固定清单 | 宿主内建工具名不同时用它覆盖 | 内建工具名是宿主词汇；默认清单是 `Bash`、`Read`、`Write`、`Edit`、`Glob`、`Grep`、`WebFetch`、`WebSearch` 等 |

### 2.1 纯函数约束不是洁癖

`buildMountPlan` 不读盘、不读时钟、不读环境变量。这正是契约能被两种语言执行的原因：每条用例都是「给这个输入，算这个输出」，而函数里任何一处环境依赖都会让两个实现算不出同一个结果——那一刻起，120 条用例就不再是契约，而是摆设。

对你的实际含义：**如果你想要一个不存在的选项，那是设计讨论，不是本地补丁。** 环境事实在你的适配器里读，读完了传进来。绝不要伸手进 SDK 去读环境。

### 2.2 `pathRoots` 的坑

传空对象不等于「不提供」。在真实 Profile 上实测：

```
$ node -e "buildMountPlan(profile, { pathRoots: {} })"
MountConfigError: 工具 openviking 的 channel_config.root_hint 取值 "cep" 在 options.pathRoots
里没有对应的根目录：可用的口令是 （空）。root_hint 决定相对路径锚定在哪个根，猜一个根
会读到另一个碰巧存在的同名文件。
code = mount_config_error | allowContinue = false
```

所以只有两种合法状态：不传 `pathRoots`（什么都不锚定，相对路径原样输出），或者把 Profile 用到的**每一个**口令都映射上。只映射一部分在设计上就是错误——半张映射表意味着某些 server 会静默读到一个「碰巧存在」的文件。

### 2.3 翻译之前先看看计划长什么样

下面是 `timeliness-analysis` 场景的真实输出，`pathRoots` 已映射到仓库根：

```
allowedTools = ["mcp__metric_platform__query_metric","mcp__metric_platform__query_ontology","mcp__metric_platform__search_kb"]
servers = ["metric_platform"]
skills = ["cep-timeliness-analysis"]
warnings = 0 []
stableSections = 1 | systemPrompt chars = 474
metric_platform = {"transport":"stdio","command":"node","args":["<repo>/mcp-server/src/server.js"],"env":{}}
skills[0] = {"name":"cep-timeliness-analysis","path":"<repo>/skills/cep-timeliness-analysis/SKILL.md","providerKey":"openviking"}
bodies = [["cep-timeliness-analysis",false,7227]]
```

同一份 Profile 在不传 `pathRoots` 时只有两处不同，而这两处都值得知道：

```
server = {"transport":"stdio","command":"node","args":["mcp-server/src/server.js"],"env":{}}
skill  = {"name":"cep-timeliness-analysis","path":"skills/cep-timeliness-analysis/SKILL.md","providerKey":"openviking"}
bodies = [["cep-timeliness-analysis",false,7227]]
```

四件值得注意的事，因为它们正是适配器最容易弄错的四件事：

- 两次运行里 `command` 都是裸名 `node`。替换它是 `nodeExecutable` 的活，而只有你的宿主能给出这个值。
- 只有 `pathRoots` 映射了根，`args` 才变成绝对路径：D4 只锚定「像路径的」参数。不映射时相对路径原样产出，由你的宿主按自己的工作目录解析——当工作目录恰好是代码根时它碰巧能用，其余情况都是「文件不存在」。
- Skill 路径同理，但失败更安静：路径是相对的时候，`loadSkillBodies` 按 cwd 读它，上面之所以报出 `7227` 字符，只是因为 cwd 就是仓库根。换任何别的目录运行，它报的是 `missing = true`，而唯一可见的症状是提示词少了一段。
- 这里 `warnings` 是 0。在不支持 CLI 的宿主上，一个带 `cli` 工具的 Profile 会为每个工具产出一条告警，而不是静默丢掉；启动时务必把 `plan.warnings` 全部打出来。

## 3. 第三步 —— 把计划翻译成宿主配置

计划带的是决定，你的宿主需要的是形状。这个映射是机械的：

| MountPlan 字段 | 宿主概念 | 规则 |
| --- | --- | --- |
| `mcpServers` | 宿主的 MCP 配置 | 一个端点一个条目。**不要**重新聚合——计划已经按端点签名合并过 |
| `allowedTools` | 宿主的白名单 | 逐字拿走。它已经是 `mcp__server__tool` 形态、已去重、已排序 |
| `deniedTools` | 宿主的拒绝清单／禁用工具 | 逐字拿走；内建工具名不同时用 `deniedTools` 覆盖 |
| `systemPrompt`／`stableSections` | 提示词注入点 | 见 §4 |
| `toolArguments` | 调用期默认参数 | 在注册期喂进去是错的——必须每次调用时合并，见 §5 |
| `skills` | 提示词段，不是工具 | 见 §4.2 |
| `cliTools` | 宿主的命令执行器 | 如果你传了 `hostSupportsCli: false`，这些是**故意**变成告警的 |
| `warnings` | 你的日志 | 启动时全部按 `warn` 打出来 |

### 3.1 DSH：带上下文对象的插件

```js
// runtime/src/index.js — the plan is translated at registration, not re-planned
function registerStableSections(ctx, plan, logger) {
  for (const section of plan.stableSections) {
    ctx.systemPrompt.section({ name: section.section, order: SECTION_ORDER, text: section.content })
  }
}
// whitelist: registered tool names, applied per agent
ctx.on('agent/created', async ({ agent }) => {
  agent.ctx.tools.restrict({ allow: registered.map((item) => item.name) })
})
```

DSH 全局注册一次工具，再对每个 agent 施加白名单；施加失败不会让 agent 创建失败，但会作为「可审计性缺口」记日志，而不是吞掉。

### 3.2 Claude Agent SDK：options 对象

```js
// runtime/claude/src/mcp-mount.js
function toHostServer(entry) {
  if (entry.transport === 'http') return { type: 'http', url: entry.url, headers: pickStrings(entry.headers) }
  return { type: 'stdio', command: entry.command, args: entry.args.slice(), env: pickStrings(entry.env) }
}
const servers = {}
for (const name of Object.keys(plan.mcpServers)) servers[name] = toHostServer(plan.mcpServers[name])
```

唯一真正的翻译是 `transport` → `type`：字段名不同，语义相同。其余（聚合、命名、环境最小集）都在上游决定了。

### 3.3 AgentScope：自己装配 Toolkit

```python
# runtime/agentscope/runtime_agentscope/mcp_mount.py
return StdioMCPConfig(
    type='stdio_mcp',
    command=entry['command'],
    args=[item for item in entry['args'] if isinstance(item, str)],
    env=provider_environment(entry, settings) or None,
    cwd=settings.get('cwd'),
)
```

AgentScope 在构造时按 `[A-Za-z0-9_-]+` 校验服务名。计划的 `sanitizeServerName` 用的是同一个字符集，所以能编译出来的计划一定能构造——但仍然要断言：宿主报的错只会说「某个字符类不允许」，不会告诉你是 Profile 的哪个条目。

### 3.4 两条在所有宿主上都成立的规矩

1. **绝不重新聚合 `mcpServers`。** 一个端点为每个工具起一个进程，正是计划要消掉的 bug（D5）。如果你的宿主想要「一个工具一个 server」，展开计划的条目——不要重新推导。
2. **绝不重算 `allowedTools`。** 名字到手时已去重、已排序、已是 `mcp__server__tool` 形态。从 Profile 重算意味着你在读计划本该隐藏的字段，然后一次 Profile 形状变化会让你的适配器坏掉，而另外三个继续工作。

## 4. 第四步 —— 注入 system prompt

### 4.1 两种形态，都真实存在

| 宿主能力 | 消费哪个 | 为什么 |
| --- | --- | --- |
| 可逐段注册提示词 | `stableSections[]`（`{section, content, source}`） | 前缀缓存可复用，且替换某一段不需要重建其余部分 |
| 只收一整段字符串 | `systemPrompt` | 什么都不丢——字符串就是从同一批段生成的 |

两者由同一份数据生成，所以不会漂移——这就是 D7 的全部内容。不要在适配器里「归一化」它们：有分段就用分段，没有就用整段。

```js
// sectioned host
for (const s of plan.stableSections) {
  ctx.systemPrompt.section({ name: s.section, order: SECTION_ORDER, text: s.content })
}
// whole-string host
options.systemPrompt = plan.systemPrompt
```

### 4.2 Skill 正文是提示词，不是工具

`buildMountPlan` 不能读文件，所以 `plan.skills[]` 只带 `{name, path, providerKey}`。读正文是另一次调用（D1）：

```js
const loaded = loadSkillBodies(plan)      // { bodies: [{name, path, providerKey, content, missing}], warnings }
for (const item of loaded.bodies) {
  if (item.missing || item.content === '') continue
  ctx.systemPrompt.section({ name: 'context:skill:' + item.providerKey, order: SKILL_SECTION_ORDER, text: item.content })
}
for (const warning of loaded.warnings) logger.warn(warning)
```

在真实 Profile 上实测：`body = cep-timeliness-analysis | missing = false | chars = 7227`。frontmatter 由 SDK 剥掉——那段 YAML 是给宿主的元信息，不是给模型的方法论。

三条规矩：

- Skill 文件缺失不能让挂载失败，但必须产出告警。静默跳过与「模型没理会这个技能」在表现上一模一样，于是人会去调模型，而问题在路径上。
- 绝不注入空段。空段对模型的意思是「这个技能存在，但它什么都没说」。
- 绝不把 Skill 做成可调用的工具。正文告诉模型*该想什么*；做成工具就要求模型先想到要调它——两者互为前提，实际就是永远调不到。

### 4.3 没有工具时仍然要有那一段

如果 Profile 没声明任何工具，工具段也不是空的——它说明本场景没有取数通道，模型不得用通用知识替代。空串会让模型以为说明丢了，然后产出一份自信但不可审计的答案。这条由 `prompt-assembly/no-tools-still-explicit` 锁住。

## 5. 第五步 —— 工具调用时的三件事（不要自己写）

### 5.1 闸门：`isToolAllowed`

```js
import { isToolAllowed } from '../sdk/cep-sdk-ts/index.js'

const verdict = isToolAllowed(plan, toolName)   // toolName may be mcp__server__tool or tool
if (!verdict.allowed) return { behavior: 'deny', message: verdict.reason }
```

在真实计划上的实测行为：

```
ALLOW mcp__metric_platform__query_metric  bare=query_metric
ALLOW query_metric                        bare=query_metric
DENY  mcp__other_server__query_metric     bare=query_metric
      reason: 工具 mcp__other_server__query_metric 不在本场景…
DENY  mcp__metric_platform__drop_table    bare=drop_table
      reason: 工具 mcp__metric_platform__drop_table 不在本场…
DENY  Bash                                bare=Bash
      reason: 工具 Bash 在 deniedTools 显式拒绝清单里：显式拒绝优先于白名单…
```

注意第三行：一个指向**另一个** server 的全名被拒绝，即便它的裸名命中了白名单。这是刻意的——放行它会把请求发给错的 Provider。裸名按裸名匹配，因为裸名本身不带 server 信息。

判定依据是 `plan.allowedTools`，绝不是宿主自己的工具清单（`list_tools()` 返回服务端提供的一切，不是本场景被允许使用的一切）。默认必须拒绝；`deniedTools` 必须压过 `allowedTools`。

### 5.2 入参：`toolArgumentView` + `mergeToolArguments` + 一层过滤

```js
const view = toolArgumentView(plan, toolName)          // {name, argument_defaults}, accepts both name forms
const merged = mergeToolArguments(view, callArgs, { task: currentTask, warnings: [] })
const { args, dropped } = filterArguments(inputSchema, merged)   // needs the schema
// if the host cannot give you inputSchema in this callback:
const fallback = stripDeclarativeKeys(merged)                    // removes only known declarative keys
```

实测：

```
view    = {"name":"query_metric","argument_defaults":{"domain":"timeliness","max_results":20}}
merged  = {"domain":"timeliness","max_results":5}
```

三层与优先级：`channel_config.default_arguments` < `tool.argument_defaults` < 本轮调用参数。本轮最高，因为默认值是场景的常量而不是强制；`argument_defaults` 高于 channel 默认，因为 Spec 是业务裁决、`channel_config` 是技术配置。

`{task}` 只在默认值里展开，且只在有任务文本时展开。没有任务文本时保留字面量**并且**追加一条告警——绝不替换成空串，因为空检索词会把定向查询变成全库扫描，而那比失败更难被发现。

过滤不是可选项。`constraints` 混着三类键，只有第一类可以发出去：

| 类别 | 例子 | 处理 |
| --- | --- | --- |
| 工具入参 | `measure`、`domain`、`query`、`max_results` | 保留，前提是 `inputSchema.properties` 声明过 |
| 场景级口径清单 | `measures[]` | 剔除；它是参考清单，不是参数 |
| 声明性约束 | `require_source_uri`、`valid_from` | 剔除；绝不发给服务端 |

MCP 的 `inputSchema` 是 `additionalProperties: false`，所以一个被当成入参发出去的声明性键会让这次调用失败——而服务端只会说「参数不合法」。有 schema 时用 `filterArguments`，没有时用 `stripDeclarativeKeys`；两者不可互换（兜底函数**故意**保留未知键，因为没有 schema 时猜哪个键是声明性约束，比让服务端拒绝更糟）。

### 5.3 结果取文本：`extractToolResultText`

```js
import { extractToolResultText } from '../sdk/cep-sdk-ts/index.js'
const text = extractToolResultText(hostResult)   // string | block array | {content} | {output} | {text}
```

实测，用的就是宿主真实返回的形状：

```
read as string      -> length = 0
extractToolResultText -> "Timeliness dropped 3.2 min, mostly from hub dwell time.\nsource: metric_platform/query_metric"
nothing to extract  -> "" ""
```

第一行就是那个 bug：把块数组当字符串读会得到长度 0，而数据就躺在 `content[0].text` 里。本仓库里这个 bug 被写过三遍，每个宿主一次。

规矩：

- 只有 `type === 'text'` 的块是证据。`image`、`tool_use`、`thinking` 都不是。
- 多个文本块按顺序用 `\n` 拼接。
- 没有内容返回 `''`，不抛异常。调用方必须能区分「工具确实没返回」（事实）与「调用失败」（故障）。
- 绝不 `JSON.stringify` 整个结果。那样写进证据字段的是转义后的块结构，不是证据。

## 6. 第六步 —— 账本

```js
const record = buildLedgerRecord({
  profile,
  scene: 'timeliness-analysis',
  principal: 'sub:u-chenxf@sf',
  resolvedBy: 'agent_default',
  tools: [{ name: 'query_metric', constraints: {...}, authz: {...} }],
  mount: { servers: Object.keys(plan.mcpServers), mergedProviders: [], channels: ['mcp', 'skill'] },
  turns: { messages: 2, toolCalls: 1, toolResults: 1 },
  runtimeLabel: 'my-host',
  outcome: 'success',
  latency: { resolve: 3, route: 1, build: 0.4 },
  nowMs: Date.now()                       // mandatory: the SDK never reads the clock
})
const path = writeLedgerLine(record, { root: '/var/lib/cep/ledger' })   // root/<day>/<manifest_id>.jsonl
```

| 输入 | 必填 | 说明 |
| --- | --- | --- |
| `profile` | 是 | `spec_version` 与 `budget` 的来源 |
| `scene`／`principal`／`resolvedBy` | 否 | 缺省取 `profile_name`／`unknown`／`agent_default` |
| `tools`、`mount`、`turns`、`runtimeLabel`、`decisions` | 否 | 落进 `tools_supplied` 与 `decisions`——让记录可审计的正是这些字段 |
| `outcome` | 是 | `success`／`degraded`／`blocked` 之一；别的值抛 `TypeError` |
| `error` | 非 success 时 | 必须是对象；非 success 却没有它，抛错 |
| `latency` | 否 | 各分项四舍五入到三位小数；`total` 是取整后各项之和再取整，保证不会互相矛盾 |
| `nowMs` | 是 | 微秒级 `ts` 由它推出 |

实测输出形状（18 个键，即落盘顺序）：

```
manifest_id,bundle_id,spec_version,profile,principal_ref,resolved_by,preloaded,tools_supplied,
decisions,conflicts,dropped,budget_declared,runtime_usage,latency_ms,outcome,error,hash,ts
ts = 2025-12-14T16:13:20.123000+08:00 | hash = sha256:d0e0a079838a78e…
```

四个不许在本地「改进」的性质：

- `ts` 固定 `+08:00` 偏移，精度到**微秒**（D6）。毫秒为零时小数部分整体不写（`...T18:42:00+08:00`），因为 `.000000` 会让同一时刻有两种字符串写法，账本按时间排序就不稳定了。
- `hash` 是「记录减去 `hash` 与 `ts` 之后的规范化 JSON」的 `sha256:`。把 `ts` 算进去会让同一份内容每次运行得到不同 hash。
- 字段名与线上 Manifest 逐字段一致。改一个名意味着服务端要再写一套解析，而那套解析迟早漂移。
- 先落本地，后回传。账本先于网络，是离线仍可审计的前提。

### 6.1 批量上报与幂等

```js
const result = await postLedgerBatch(upload, principal, records)   // {appended, skipped}
```

- 每批 1 到 100 条（`MAX_BATCH_RECORDS`）；空批直接抛错，而不是白跑一次往返。
- 端点按 `manifest_id` 去重，返回 `appended`／`skipped`——所以超时后重试同一批是安全的，而「skipped」不是错误。
- `createLedger({root, upload, principal})` 包住了排队、定时冲刷（默认 15 秒）、最多 3 次重试（间隔 2 秒），对外是 `record`、`flush`、`pendingCount`、`close`。
- 重试批次，不要手工重试单条。端点幂等性的存在意义就是处理「半个批次」。

## 7. 第七步 —— 自检

```js
const report = checkDecoupled({ mountState, profileClient })   // or { mount: {...}, requestLog: [...] }
```

```
decoupled = false | checks = mounted=false spec_hash_present=false no_context_refetch_after_mount=false constraints_localized=false
```

你只需要交出两个只有你的宿主知道的事实：是否发生过挂载（以及何时），和 profile 客户端的请求日志——日志里每一条就是一次上下文请求。等价形状都接受（`{mount:{profile, mountedAt}, requestLog}` 或 `{mounted, profile, mountCompletedAt, requests}`），检查读的是它们的共同语义，不是你的数据结构。

| 检查 | 何时通过 | detail 文案 |
| --- | --- | --- |
| `mounted` | 已挂载 | `尚未挂载` 或 `挂载于 <ISO>` |
| `spec_hash_present` | `Profile.spec_hash` 是非空字符串 | 那个 hash |
| `no_context_refetch_after_mount` | 挂载时刻之后上下文请求数为 0 | `挂载后新增上下文请求 N 次（允许 0 次）` |
| `constraints_localized` | 每个工具都有非空 `constraints` | `全部工具的约束已随 Profile 下发`，或者列出约束为空的工具 |

「什么叫解耦」不是口号，就是第三项检查：上下文在挂载期取一次，之后运行时从已经持有的 Profile 推导一切。另外三项之所以存在，是因为：什么都没挂载时「零请求」毫无意义；hash 缺失时也一样；工具到手却没有约束时，同样是瞎子。这三项正是「号称解耦、实际仍在摸黑」的三种形态。

这份报告进 CI 就是一条红色断言，进运维手册就是操作员引用的那段话。它为假的时候，不要把它说软。

## 8. 验收清单

按顺序跑；每一条现在修都便宜，以后修都贵。

| # | 检查 | 怎么看 |
| --- | --- | --- |
| 1 | Profile 拉到了，缓存也生效 | 启动两次：`source` 从 `network` 变 `revalidated` |
| 2 | 离线兜底生效 | 停掉 CEP 再启动：`source = offline_cache`、`stale` 为真，且有告警 |
| 3 | 403 不被降级 | 撤掉一个 scope：适配器必须失败，不能回落缓存 |
| 4 | `plan.warnings` 全部打出来 | 不支持 CLI 的宿主上，带 `cli` 工具的 Profile 每个工具一条告警 |
| 5 | `allowedTools` 逐字拿走 | 与 `plan.allowedTools` 对比：不多不少 |
| 6 | 宿主内建工具被拒 | 拿 `Bash`（或你那边的等价物）过闸门：拒绝，理由是 `deniedTools` |
| 7 | 指向别的 server 的全名被拒 | `isToolAllowed(plan, 'mcp__other__<allowlisted-tool>')` → `false` |
| 8 | 默认参数真的到了 | 不带必填项调一次工具，确认默认值被合并进去，而不是被服务端拒绝 |
| 9 | 声明性键没到服务端 | 断言 `dropped` 里出现 `valid_from`／`require_source_uri`／`measures`（按场景） |
| 10 | 有数据时取到的文本非空 | 打出 `extractToolResultText(result)` 的长度；调用成功却得到 0，就是块数组那个 bug |
| 11 | `{task}` 被替换了 | 在发出的入参里 grep 字面量 `{task}`——有任务文本时它不该在 |
| 12 | 账本先落本地再回传 | 断网跑一轮：`root/<day>/` 下仍然必须出现一行 `.jsonl` |
| 13 | 重放的批次被跳过而非重复 | 同一批记录调两次 `postLedgerBatch`：第二次 `skipped > 0` |
| 14 | `checkDecoupled` 返回 `decoupled: true` | 完整挂载一次、跑一轮之后，四项全过 |
| 15 | 另外两个实现仍然全绿 | `make sdk-verify` 与 `make sdk-py-verify`——你没改 SDK，但请证明它 |

如果 5~13 里有一条红了，原因几乎总是适配器重新推导了计划已经决定的东西。先去找聚合、命名、默认参数、结果取文本的「第二份实现」，再去找契约的问题。

## 9. 常见坑

下面每一条都是本仓库真实发生过的缺陷，不是假设。

### 9.1 `content` 是块数组——按字符串读会得到长度 0

宿主返回的是 `[{type:'text', text:'…'}]`。当字符串处理的代码拿到 `0`，而且这段代码看起来是对的，因为它从不抛错。DSH、Claude SDK、AgentScope 各踩过一次。用 `extractToolResultText`。

### 9.2 全名与裸名不对称

`list_tools()` 返回 `mcp__server__tool`；`get_tool()` 要 `tool`。每个宿主都有某个版本的这种不对称。混用的结果是「工具在清单里却调不到」，读起来像连接问题。只在一个地方做归一：闸门用 `isToolAllowed`，入参用 `toolArgumentView`。

推论：裸名是**最后一个** `__` 之后的部分，不是第三段。服务名撞名时带指纹后缀（`a_b__cafa3589`），于是出现 `mcp__a_b__cafa3589__tool_b` 这种四段名。按固定位置切分，恰好会把「端点消歧」造出来的那些工具丢掉。

### 9.3 默认参数静默没生效

某个场景为本体工具固化了 `domain`，因为服务端 schema 把它标成必填。适配器忘了合并，模型就不会传，服务端回「参数不合法」。没有任何东西提示「本来有个默认值，它丢了」。Claude 适配器有一段时间就是这样发布的：同一份 Profile 在 DSH 上能调、在它这里不能——这是两个宿主的行为分叉，不是风格差异。

### 9.4 同一段相对路径在两个根下不能合并

如果端点签名排除 `root_hint`，那么两个不同根下的 `mcp-server/src/server.js` 看起来就是同一个端点，计划会把它们合并。于是其中一个脚本永远不会被启动，调用静默走错 Provider——而且没有任何报错（D5）。计划把 `root_hint` 算进签名，并在清洗后重名时追加端点指纹。不要把服务名「简化」回清洗前的形态。

### 9.5 `env` 不能继承宿主的 `process.env`

`{...process.env, ...cfg.env}` 会把宿主的 API Key、云厂商凭据、内部 token 一并交给一个第三方 MCP 子进程。这是凭据泄露，不是便利（D3）。计划只产出最小集；适配器可以补上 `PATH` 与 `HOME`，因为它知道宿主环境——这就是完整清单。DSH 侧实测过：它以前什么都传，那处改动的性质是「修复泄露」，不是「行为退化」。

### 9.6 声明性约束被当工具入参发出去

`valid_from`、`require_source_uri`、`measures` 是给模型的指令，不是工具的入参。在 `additionalProperties: false` 下，把它们发过去会让每一次调用都失败。有 schema 时用 `filterArguments`；没有时退回 `stripDeclarativeKeys`，并且绝不要手抄那份键名清单。

### 9.7 传 `pathRoots: {}` 不等于「不做锚定」

§2.2 讲过，这里再重复一次，因为它是新适配器撞上的第一个错：空映射就是一张解析不出任何 `root_hint` 的映射，SDK 会抛 `MountConfigError`，而不是猜一个根。要么整个不传这个键，要么把每个口令都映射上。

## 附录 A —— 适配器必须提供的环境事实

| 事实 | 从哪来 | 典型值 | 猜了会怎样 |
| --- | --- | --- | --- |
| `pathRoots` | 从你自己的文件位置推导，绝不写死 | `{cep: <repo>, cep_code: <repo>, runtime: <repo>/runtime}` | 写死的绝对路径在目录一搬走时就全挂，而报错说的是「文件不存在」，不是「根不对」 |
| `nodeExecutable` | `process.execPath`／`sys.executable` | `/usr/local/bin/node` | 裸名 `node` 可能解析到与宿主不同的运行时，子进程在握手阶段就失败 |
| `providerEnv` | 部署配置 | `{CEP_BASE_URL: 'http://127.0.0.1:8010'}` | 空的 Provider 环境会得到一个能启动、却连不上 CEP 的子进程 |
| `hostSupportsCli` | 你能不能执行命令 | 多数 SDK 宿主是 `false` | 不能却说 `true`，等于静默丢掉一条已声明的能力 |
| `includeSectionSource` | 仅排障用 | `false` | 生产环境置 `true` 会破坏前缀缓存复用，且每次 Profile 修订都改变提示词 |
| `deniedTools` | 宿主的内建工具名 | 除非名字不同，用默认值 | 落单的宿主特有工具名会一直可达 |

有两项是逐部署而异的，必须是配置而不是常量：`cepBaseUrl` 与 `cacheDir`。本仓库的规矩在这里同样适用——SDK 从不猜位置，因为写错地方看起来和正常工作一模一样。

## 附录 B —— 三个现存适配器，当参考实现读

| 宿主 | 入口 | 读它学什么 | 非注释行数 |
| --- | --- | --- | --- |
| DSH | `runtime/src/index.js` | 分段注册提示词、`tools.restrict` 白名单、消息级账本 | 2218 |
| Claude Agent SDK | `runtime/claude/src/mcp-mount.js` | 四层权限模型、用 `canUseTool` 同时做闸门+过滤+默认参数 | 989 |
| AgentScope | `runtime/agentscope/runtime_agentscope/` | 手装 Toolkit、`ToolMiddlewareBase.on_tool_call`、`enable_tools` 不是安全边界 | 557 |

这些行数是改造完成后记录在项目计划里的数值；DSH 与 AgentScope 两个数用「非空、非注释」口径可以精确复现，而 `runtime/claude/` 正在被并行修改，会继续变。

如果你要接一个全新的宿主，先读 AgentScope 那份：它最小，原生支持最少，而它里面每个变通都注明了宿主为什么要求这么做。
