# CEP Claude Runtime（runtime/claude）

[English](README.md) | **中文**

基于 **Claude Agent SDK** 的 CEP Agent 运行时。它从 CEP 取一次场景 Profile，之后自持执行：稳定段直接作为 system prompt，`channel_config` 直接翻译成宿主原生接入方式（MCP server / Skill 路径 / CLI 命令），用 SDK 自己的 MCP 客户端直连 Provider——**给接入方式，不代取数据**。

- 包名：`@cep/cep-runtime-claude`
- 实测安装版本：`@anthropic-ai/claude-agent-sdk@0.3.337`（`node_modules` 内实际版本，非声明值）
- Node：>= 20（本机实测 v24.22.3）
- 依赖形态：**有 pnpm 依赖**（与同仓库零依赖的 `runtime/dsh/` 不同）

---

## 一、这个 Runtime 与 `runtime/dsh/`（DSH）的区别

两套 Runtime 并列存在，不是替换关系。

| 维度 | `runtime/dsh/`（DSH 宿主） | `runtime/claude/`（本包） |
| --- | --- | --- |
| 宿主 | DeepSeek Harness 内核 | Claude Agent SDK 自带 CLI 子进程 |
| 依赖 | 零依赖，`node` 直接跑 | `pnpm install` 装 `@anthropic-ai/claude-agent-sdk` |
| Profile 契约 | `GET /v1/profiles/{scene}` | **同一份契约，逐字段相同** |
| 工具接入方式 | 宿主自己的 MCP 客户端 | SDK 的 `options.mcpServers` |
| 账本字段 | CEP Manifest | **同一套字段**（可直接批量回传） |
| 代码关系 | — | **刻意不 import `runtime/dsh/`** |

「工具接入方式相同」指的是**设计**相同：两边都把 `channel_config` 当「怎么接」的说明，都按 `root_hint` 把相对路径锚定成本机绝对路径，都用宿主原生 MCP 客户端直连 Provider，都不经 CEP 代理取数。

「刻意不 import」是硬要求：一套装不上不能把另一套带崩。因此 `profile-client`、`system-prompt`、`mcp-mount`、`manifest-ledger` 在本目录下各自独立实现了一份，行为对齐、代码不共享。

---

## 二、安装与运行

```bash
# 1. 安装依赖（或用 make claude-install）
cd runtime/claude
node /path/to/pnpm.mjs install

# 2. 跑测试（54 条，node:test，不需要真实 CEP，也不起 CLI）
make claude-test          # 等价：node --test test/*.test.mjs

# 3. 交互式对话（多轮，需要真实凭据，见第三节）
make claude-chat

# 4. 跑演示（五阶段；阶段 4 需要真实凭据，见第三节）
make claude-demo

# 5. 完整校验（安装 + 测试 + 演示，演示允许退出码 2）
make claude-verify
```

前置条件：CEP 服务在 `CEP_BASE_URL`（默认 `http://127.0.0.1:8010`）可访问，或本地已有该场景的 Profile 缓存。

可用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CEP_BASE_URL` | `http://127.0.0.1:8010` | CEP 服务地址 |
| `CEP_SCENE` | `timeliness-analysis` | 场景名 |
| `CEP_PRINCIPAL` | `sub:u-cep-runtime-claude@sf` | 主体引用 |
| `CEP_SCOPES` | 见 `scripts/demo.mjs` | 能力域 scope 列表 |
| `CEP_CLAUDE_HOME` | `<cep>/.cep-runtime/claude-runtime` | 隔离 home（Profile 缓存与账本） |

演示脚本的退出码有语义，不要美化：

- `0` 全流程完成，含真实自然语言回答
- `2` **环境不足**：进程起来了、MCP 挂上了、工具加载了，但真实推理被拒（缺凭据 / 限额）
- `1` 真错误：拿不到 Profile、装配失败、协议异常

`make claude-demo` 把这个边界识别为**既定期望**：脚本自身仍返回 `2`，但 Make 目标会打印一行边界说明并以 `0` 退出——把一个已知的环境边界报成 `make: *** Error 2`，会让人以为目标坏了，而真正的代码故障会被这条假红淹没。
真故障仍然失败：非 `0` 非 `2` 的退出码会被原样透传，并明确打印「这不是缺凭据，上面的报错需要修」。

### 交互式对话（`make claude-chat`）

`make claude-demo` 跑一轮就退出，用来核对装配证据；要做多轮对话用 `make claude-chat`
（或 `cd runtime/claude && node scripts/chat.mjs`）：

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # 或 ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
make claude-chat
```

启动后先挂载一次 Profile，然后逐行读输入；每读完一行就调一次 `runTurn()`，并把上一轮的
`session_id` 以 `resume` 传回，因此第二轮看得到第一轮说过的话。轮次之间不重新取 Profile，
也不重新挂 MCP。

交互命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示命令列表 |
| `/new` | 下一轮开新会话（不续上一轮历史） |
| `/session` | 显示当前会话标识 |
| `/exit`、`/quit` | 退出 |

退出码：`0` 正常退出；`2` 试过但没有任何一轮成功（通常是缺凭据/限额）；`1` 启动阶段
真错误（拿不到 Profile、装配失败）。无凭据时脚本仍会完成挂载并把环境边界打印出来，
不会假装对话成功。

---

## 三、凭据要求与它的边界（必读）

**本机实测：没有有效的 Anthropic 凭据。** 因此这个 Runtime 的验收边界是：

> 进程能起、`system/init` 能拿到、MCP server 能被挂载并被 SDK 报告为 `connected`、Profile 声明的工具被加载、案例代码完整可运行。
>
> **真实对话没有跑通，也不假装跑通。** 阶段 4 会停在这里。

实测到的两种失败形态（都归为「环境不足」，退出码 2）：

1. 完全没有任何凭据 → `apiKeySource=none`，assistant 消息带 `error: authentication_failed`，正文是 `Not logged in · Please run /login`。
2. 凭据存在但无效 / 额度耗尽 → 对应的 `rate_limit`、`billing_error`、`429` 等信号，同样归为环境不足。

演示到阶段 4 会打印：

```
已达成本机环境边界：装配成立，推理调用被拒。
归类=environment，错误码=authentication_failed
...
补全方法：设置环境变量 ANTHROPIC_API_KEY（真实 Anthropic 凭据），
或设置 ANTHROPIC_BASE_URL 指向可用的兼容网关
（此时通常还要一并设置 ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY）。
```

要真正跑通端到端对话，必须由使用者自备下面任一组合：

```bash
# 方式一：真实 Anthropic 凭据
export ANTHROPIC_API_KEY=sk-ant-...

# 方式二：兼容网关
export ANTHROPIC_BASE_URL=https://your-gateway.example.com
export ANTHROPIC_AUTH_TOKEN=...        # 或 ANTHROPIC_API_KEY
```

本仓库不含任何凭据，也不会替你申请。补全后 `make claude-demo` 应能走完五个阶段（阶段 4 出真实结果，而不是停在 `system/init`）。

**为什么把「环境不足」单独设一个退出码**：缺凭据需要人去补配置，重试一万次也不会成功；运行错误需要人改代码。混成同一个 `1`，CI 会把「没配凭据」当成「代码坏了」，最后没人再认真看红灯。

**为什么 `ready` 与「有没有答出来」分开**：无凭据时 `ready` 仍然为真（init 到手 + MCP `connected`），否则这套代码在无凭据环境里永远只能证明「跑失败」，证明不了「装配正确」。

---

## 四、安全边界：只放 Profile 声明的工具

一个做业务时效分析的只读 Runtime **不该有 shell**。Claude Code 自带 `Bash`、`Read`、`Write`、`Grep`、`WebFetch` 等工具，拿到它们等于把只读分析助手变成一台有 shell 的机器：能改配置、能读环境变量里的凭据、能把数据写到任意地方。

因此本运行时的白名单是**默认拒绝**，不是「默认允许 + 排除」，四层叠加：

| 层 | SDK 选项 | 作用 |
| --- | --- | --- |
| 1 | `tools: []` | 从可用工具集里整体移除全部宿主自带工具 |
| 2 | `disallowedTools` | 显式排除高危名单（`Bash`、`BashOutput`、`KillShell`、`Read`、`Write`、`Edit`、`MultiEdit`、`NotebookEdit`、`Glob`、`Grep`、`WebFetch`、`WebSearch`、`Task`、`Agent`、`TodoWrite`、`AskUserQuestion`）——纵深防御，防止某版本忽略第 1 层 |
| 3 | `allowedTools` | 只自动放行 Profile 声明的 MCP 工具（形如 `mcp__<server>__<tool>`） |
| 4 | `canUseTool` | 最后一道闸：不在白名单里的一律 `deny`，并把拒绝原因写进账本 |

另外两条易被忽略、但同样属于边界的设置：

- **`settingSources: []`**：不加载宿主用户的 `~/.claude`、项目 `.claude` 设置。那些设置里可能有 hooks、额外 MCP server、`CLAUDE.md`——任何一项都会绕过白名单。**白名单只在「没有别的来源再加工具」时才是白名单。**
- **Provider 进程不下发宿主凭据**：MCP 子进程的 `env` 只含 `PATH`、`HOME`、Profile 声明的 `env` 与运行时注入的 `providerEnv`。`ANTHROPIC_*` 一律不透传——Provider 是只读数据源，不需要模型凭据，给了等于把数据源接进计费账户。

关于第 4 层的一个已知细节：SDK 会提示 `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`，因为 `allowedTools` 里已列出的工具会在回调之前被自动放行。这是预期行为——第 3 层负责「已声明的能用」，第 4 层负责「没声明的一律不行」。要让**每一次**调用都过回调，需要改用 `PreToolUse` hook，这一点列在第九节「还缺什么」里。

---

## 五、场景解析：命中即采用，零命中沿用上一次

每轮执行前都用本轮任务文本解析一次场景：命中规则即用；零命中沿用上一次；若解析出别的场景且本地缓存里有该场景的 Profile 就切换过去，取不到则告警并保持当前场景。

四种结局，以及账本里 `resolved_by` 记什么：

| 情形 | 行为 | `resolved_by` |
| --- | --- | --- |
| 任务文本命中意图规则 | 采用命中的场景 | `intent_rules` |
| 零命中，本会话有上一次场景 | 沿用上一次（日志写明是沿用） | `agent_default` |
| 零命中、无记忆、有配置兜底场景 | 采用配置场景 | `agent_default` |
| 零命中、无记忆、无配置场景 | 抛 `SceneUnresolvedError`，不许拿空场景静默跑 | — |

切场景不静默重挂。切一次等于换掉 system prompt、工具白名单与权限，代价大且可能失败；取不到目标场景的 Profile（CEP 只编译了当前场景、本地也没有缓存）时，本运行时告警并保持当前场景，这一轮账本记**实际**口径——`resolved_by` 是 `agent_default`（沿用），不是 `intent_rules`（命中）。静默重挂会让人以为换了场景、实际还在用旧口径。

实现：`src/scene-tracker.js`（87 行）只有一个变量记「本会话上一次成功解析的场景」加上日志；归一化、纯匹配、择优顺序与四种结局都在 SDK 里，本包只持有记忆。测试：`test/scene-resolution.test.mjs` 6 条（命中规则、零命中沿用、无记忆且无默认场景、同一运行时连续两轮、命中但无缓存告警保持、命中且有缓存切换）。

---

## 六、能力供给：按接入端点聚合，不是按工具

需求一的核心是「不代取数据」。`channel_config` 是给宿主看的接入说明，不是 CEP 的取数端点。

`tools[]` 里 `channel=mcp` 的工具被翻译成 `options.mcpServers`，聚合分两级：

1. **工具 → Provider**：优先取 `tool.provider_id`（可选字段，向后兼容）；缺省时按 `channel_config` 在 `providers[]` 里唯一匹配；都解析不到时按端点指纹造稳定名。
2. **Provider → 接入端点**：按 `transport`、`command`、`args`、`env`、`url` 的指纹合并。

第 2 级不能省：本仓库演示期 `metric_platform`、`ontology`、`rag` 三个 Provider 指向**同一个** `mcp-server`。只按 `provider_id` 聚合会得到三条一模一样的 stdio 描述，也就是为同一个服务拉起三个进程。合并后条目名取组内字典序最小的 provider 名，被合并的 provider 记在 `mergedProviderIds` 里。

真实跑出来的聚合结果（`make claude-demo` 阶段 3，本次实测）：

```json
{
  "metric_platform": {
    "type": "stdio",
    "command": "/path/to/node/bin/node",
    "args": [
      "/path/to/repo/mcp-server/src/server.js"
    ],
    "env": {
      "PATH": "/path/to/node/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "HOME": "/home/you",
      "CEP_BASE_URL": "http://127.0.0.1:8010",
      "CEP_PRINCIPAL": "sub:u-cep-runtime-claude@sf",
      "CEP_SCOPES": "context.read,tool.read,metric:read:sc,ontology:read:logistics,rag:read:kb"
    }
  }
}
```

三个 Provider / 三个工具 → **一个** server 条目、**一个**子进程。

几个翻译细节：

- `transport: stdio` → `{ type:'stdio', command, args, env }`；`transport: http` → `{ type:'http', url }`。
- `command: node` 换成 `process.execPath`：Profile 是跨机器产物，`node` 表示「用宿主自己的运行时」，而宿主的 `PATH` 里通常没有 node。
- 参数里的相对路径按 `root_hint` 就近锚定成绝对路径。子进程工作目录不由本运行时决定，靠工作目录去碰运气会得到「MCP 连上了但工具全空」这种极难归因的症状。
- `channel=skill` / `channel=cli` 的工具**不进** `mcpServers`，只解析成绝对路径 / 命令交给宿主，见第七节。
- `channel=http` 的工具登记为调试通道、不挂载：它对应 `POST /v1/providers/{id}/read`，需求一明确它保留为本地 fixtures 的调试通道，不再是主链路。

---

## 七、Skill 与 CLI 通道的处理

| 通道 | 本 Runtime 的处置 | 是否代取数据 |
| --- | --- | --- |
| `mcp` | 生成 `options.mcpServers`，由 SDK 拉起子进程或连已有地址 | 否 |
| `skill` | 解析 `name` / `path` 成绝对路径，作为接入说明交给宿主 | 否 |
| `cli` | 解析 `command` / `args_template` / `stdin_template` 成命令描述 | 否 |
| `http` | 登记为调试通道，仅在显式 `includeHttpChannel` 时才尝试接入 | 是（仅调试） |

Skill 通道当前只做「解析 + 报告」，不假装挂载。原因写清楚：SDK 0.3.337 的 `skills` 选项只认**已发现**的 skill 名（`.claude/skills/` 布局或 `plugin:skill` 形式），而 Profile 下发的是仓库内 `skills/cep-timeliness-analysis/SKILL.md` 这样的路径，两者不是同一种布局。把它硬塞进 `skills` 只会得到一个静默无效的挂载——那比明确说「未挂载」更糟。

---

## 八、代码结构

```
runtime/claude/
  package.json
  src/                          1,822 行 / 9 个 .js
    runtime.js                    699  mount / runTurn / checkDecoupled / 失败归类
    mcp-mount.js                  412  channel_config → mcpServers / 白名单 / 四层防御
    profile-client.js             219  拉 Profile：ETag/304、内存+磁盘缓存、离线回落、版本拒绝
    manifest-ledger.js            127  本地 JSONL 账本（字段与 CEP Manifest 一致）
    scene-tracker.js               87  场景记忆（一个变量记上一次解析出的场景）+ 日志
    index.js                       87  公开门面（唯一对外入口）
    paths.js                       80  根目录推导、root_hint 解析、时间格式
    sdk.js                         57  本运行时对 sdk/cep-sdk-ts 的唯一依赖面
    system-prompt.js               54  稳定段 → system prompt；口径常量 → 附加段
  scripts/
    demo.mjs                          五阶段演示案例
    chat.mjs                          交互式多轮对话（逐行读输入，resume 续会话）
  test/                          6 个文件 / 54 条
    profile-mount.test.mjs         19 条：拉取、缓存、离线、版本、聚合、白名单、确定性、通道边界（撞名、Skill 来源、cli 可见性）
    runtime-ledger.test.mjs        11 条：四层防御、失败归类、账本格式、解耦自检、中断
    message-summary.test.mjs        8 条：演示摘要不许说谎（正文全文输出、长度不误算、真空结果如实、单行不换行）
    scene-resolution.test.mjs       6 条：命中规则、零命中沿用、无记忆且无默认场景、同一运行时连续两轮、命中但无缓存告警保持、命中且有缓存切换
    public-facade.test.mjs          3 条：公共门面能被加载、核心导出齐全、经门面真能构建挂载计划
    session-resume.test.mjs         7 条：首轮不带 resume、第二轮续上、result 优先于 init、freshSession 开新会话、切场景清空、取不到不清空、重新挂载丢会话
  README.md
```

### 解耦自检（R7）

`runtime.checkDecoupled()` 用**证据**而不是自我声明来断言「挂载后不再回源问上下文」，四条断言：

| 断言 | 判据 |
| --- | --- |
| `mounted` | 挂载已发生，并给出挂载时刻 |
| `spec_hash_present` | Profile 带 `spec_hash`，本次执行的依据可被指认 |
| `no_context_refetch_after_mount` | Profile 客户端的请求留痕里，挂载时刻之后新增请求数必须为 0 |
| `constraints_localized` | 每个已挂载工具的 `constraints` 非空——口径常量确实在本地，不必回源再查 |

只需第一条就够的话，等于自证清白：「代码里没有第二次调用」并不能证明某条分支不会偷偷回源。

---

## 九、还缺什么（如实记录）

1. **真实对话未验证**。本机无凭据，端到端只到 `system/init` 与 MCP `connected`。补全凭据后应重跑 `make claude-demo` 并确认阶段 4 产出了真实结果。
2. **每次工具调用都过闸需要 `PreToolUse` hook**。当前 `allowedTools` 会遮蔽 `canUseTool`（SDK 已提示），第 4 层实际只兜底「未声明」的工具。要做到「连已声明的调用也逐次审计」，应改用 hook 并把每次判定写进账本。
3. **Skill 通道只解析不挂载**。需要等 SDK 支持「按路径注册单个 skill」，或由宿主在 `skills` 目录里预置。
4. **CLI 通道只给描述不执行**。命令模板的中文占位符还没有求值器，目前由宿主自行渲染。
5. **批量上报未接**。账本已按 `manifest_id` 与 CEP 同构落盘，但 `POST /v1/manifests/batch` 的发送端还没写（DSH Runtime 侧已实现，本包可参照并对齐重试/幂等语义）。
6. **会话续跑已接，但只验到接线层**。`runTurn()` 现在把上一轮的 `session_id` 以 `resume` 传回去，因此第二轮能看到第一轮说过的话；切场景时主动清空（换场景即换口径），`freshSession: true` 可显式开新会话，`report.sessionId` 与 `getSessionId()` 供调用方做跨进程续跑。锁住这条的是 `test/session-resume.test.mjs` 的 7 条用例。**尚未验证的**：真实凭据下的多轮对话——本机无凭据，验的是「传了 resume、切场景清了、取不到不清空」，不是「模型真的记住了上一句」。
7. **`mergedProviderIds` 的命名可能反直觉**。三个 Provider 合并后条目名叫 `metric_platform`（字典序最小），对不熟悉的读者看不出它还服务 ontology 与 rag。更彻底的做法是给 Provider 增加显式的 `mcp_server_name` 字段，把命名权交回配置。
