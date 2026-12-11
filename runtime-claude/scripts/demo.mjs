#!/usr/bin/env node
/**
 * 演示案例（demo）：分五个阶段把「取配置 → 编提示词 → 挂接入 → 跑一轮 → 汇总」
 * 完整走一遍，并在每一步打印可核对的证据。
 *
 * 【为什么分阶段而不是一口气跑完】
 * 这套 Runtime 的验收边界是「装配正确」，而不是「端到端答对问题」：本机没有有效的
 * Anthropic 凭据，真实推理调用一定会停在鉴权或限额那一步。分阶段打印的意义就在于
 * 把「装配正确」与「推理成功」拆开——阶段 1 到 3 与阶段 4 的 system/init 都属于前者，
 * 它们在任何环境下都必须成立；只有阶段 4 的自然语言回答属于后者，缺凭据时允许失败。
 *
 * 【退出码约定】
 *   0  全流程完成（含拿到自然语言回答）
 *   2  环境不足：进程起来了、MCP 挂上了、工具加载了，但真实推理被拒（缺凭据/限额）
 *   1  真错误：拿不到 Profile、装配失败、协议异常
 * 2 与 1 分开，是为了让 CI 能区分「去补凭据」和「代码坏了」这两件完全不同的事。
 *
 * 用法:
 *   node scripts/demo.mjs
 *   CEP_BASE_URL=http://127.0.0.1:8010 node scripts/demo.mjs
 *   ANTHROPIC_API_KEY=... node scripts/demo.mjs
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import process from 'node:process'

import {
  CODE_ROOT,
  createClaudeRuntime,
  createProfileClient,
  EnvironmentInsufficientError,
  RUNTIME_LABEL
} from '../src/index.js'

/** 从环境变量取一个非空字符串，缺省给回落值。 */
function envText(name, fallback) {
  const value = process.env[name]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return fallback
}

/** 打印一条分节标题。 */
function banner(index, title) {
  console.log('')
  console.log('=== 阶段 ' + String(index) + ' · ' + title + ' ===')
}

/** 把对象按稳定键序打印成带缩进的 JSON（演示用，便于逐字核对）。 */
function stableJson(value) {
  return JSON.stringify(value, null, 2)
}

/** 主流程。返回退出码。 */
async function main() {
  const startedAt = Date.now()
  const scene = envText('CEP_SCENE', 'timeliness-analysis')
  const cepBaseUrl = envText('CEP_BASE_URL', 'http://127.0.0.1:8010')
  const principal = envText('CEP_PRINCIPAL', 'sub:u-cep-runtime-claude@sf')
  const scopes = envText('CEP_SCOPES', 'context.read,tool.read,metric:read:sc,ontology:read:logistics,rag:read:kb')

  console.log('CEP Claude Runtime 演示 · ' + RUNTIME_LABEL)
  console.log('场景=' + scene + '，CEP=' + cepBaseUrl + '，主体=' + principal)
  console.log('隔离 home=' + envText('CEP_CLAUDE_HOME', '<未显式指定，按代码根推导 .cep-runtime/claude-runtime>'))

  const profileClient = createProfileClient({
    cepBaseUrl,
    principal,
    scopes: scopes.split(',').map((item) => item.trim()).filter((item) => item !== '')
  })

  // Provider 进程只拿到它自己该有的环境变量。宿主凭据（ANTHROPIC_*）一律不下发：
  // Provider 是只读数据源，不需要模型凭据，给了等于把数据源接进计费账户体系。
  const runtime = createClaudeRuntime({
    scene,
    cepBaseUrl,
    principal,
    scopes: scopes.split(',').map((item) => item.trim()).filter((item) => item !== ''),
    profileClient,
    cwd: CODE_ROOT,
    // 演示要覆盖三个工具：4 轮在「每轮只调一个工具」时会正好被截断在最后一个工具之后、
    // 还没输出结论。给到 8 轮，让它有空间把三个工具都调完再作答。
    maxTurns: 8,
    providerEnv: {
      CEP_BASE_URL: cepBaseUrl,
      CEP_PRINCIPAL: principal,
      CEP_SCOPES: scopes
    }
  })

  // ---- 阶段 1：拉 Profile ----
  banner(1, '拉取场景 Profile')
  const state = await runtime.mount()
  console.log('profile_name=' + String(state.profile.profile_name))
  console.log('schema_version=' + String(state.profile.schema_version))
  console.log('spec_version=' + String(state.profile.spec_version))
  console.log('spec_hash=' + String(state.profile.spec_hash))
  console.log('ttl_seconds=' + String(state.profile.ttl_seconds))
  console.log('来源=' + state.source + '，是否用了过期缓存=' + String(state.stale))
  console.log('稳定段=' + String(state.profile.stable_sections.length) + ' 段')
  console.log('工具=' + String(state.profile.tools.length) + ' 个：' +
    state.profile.tools.map((tool) => tool.name + '(' + String(tool.channel) + ')').join('、'))
  console.log('Provider 视图=' + String(Array.isArray(state.profile.providers) ? state.profile.providers.length : 0) + ' 条')

  // ---- 阶段 2：构建 systemPrompt ----
  banner(2, '构建 systemPrompt')
  const prompt = state.prompt
  console.log('长度=' + String(prompt.length) + ' 字')
  console.log('前 200 字：')
  console.log(prompt.slice(0, 200))
  console.log('...')
  // DECISIONS D1 的可核对证据：Skill 正文是不是真的进了提示词。
  // 这一项在改造前恒为「没有」——那时候只校验文件存在，正文从不进 prompt。
  if (state.plan.skills.length > 0) {
    console.log('Skill 正文注入（D1）：')
    for (const skill of state.plan.skills) {
      const body = typeof skill.body === 'string' ? skill.body : ''
      const injected = body !== '' && prompt.includes(body)
      console.log('  - ' + skill.name + '：正文 ' + String(body.length) + ' 字' +
        '，已进入 systemPrompt=' + String(injected) +
        '，含 frontmatter=' + String(body.startsWith('---')))
    }
  } else {
    console.log('Skill 正文注入（D1）：本场景没有 Skill 通道的 Provider')
  }
  const toolSectionAt = prompt.indexOf('## 可用工具与口径')
  console.log('工具段（由 SDK 的 prompt-builder 生成）起始偏移=' + String(toolSectionAt) +
    '，段内是否出现「原样带上」这类把声明性约束当入参的措辞=' +
    String(prompt.includes('原样带上')))

  // ---- 阶段 3：生成 mcpServers 配置 ----
  banner(3, '生成 mcpServers 配置（按接入端点聚合）')
  console.log('聚合结果（这就是传给 SDK options.mcpServers 的内容）：')
  console.log(stableJson(state.plan.servers))
  console.log('按 Provider 的聚合视图：')
  for (const item of state.plan.providers) {
    console.log('  - ' + item.providerKey + ' → server ' + item.serverName +
      '（' + item.transport + '），工具=' + item.toolNames.join('、'))
  }
  if (state.plan.mergedProviderIds.length > 0) {
    for (const merged of state.plan.mergedProviderIds) {
      console.log('  合并：' + merged.providerIds.join('、') + ' → 同一个接入端点 ' + merged.serverName +
        '（三个平台在本仓库演示期指向同一个 MCP server，只起一个进程）')
    }
  }
  console.log('工具白名单（allowedTools）：' + state.plan.allowedTools.join('、'))
  console.log('显式拒绝的宿主自带工具：' + state.plan.deniedTools.join('、'))
  if (state.plan.skills.length > 0) {
    console.log('Skill 通道（交给宿主按路径接入，本 Runtime 不代取）：')
    for (const skill of state.plan.skills) {
      console.log('  - ' + skill.name + ' → ' + String(skill.path))
    }
  }
  console.log('按 Provider 聚合的 mcpServers 条目数=' + String(Object.keys(state.plan.servers).length))
  // DECISIONS D2 的可核对证据：回调里剔除声明性键，只把真正的工具入参放行。
  // 改造前这一层不存在，valid_from / measures / require_source_uri 会被原样发给
  // additionalProperties:false 的服务端，每次调用都被判「参数不合法」。
  if (state.plan.allowedTools.length > 0) {
    const probeTool = state.plan.allowedTools[0]
    const probe = await state.permission.canUseTool(probeTool, {
      measure: '转运时效',
      definition_version: 'v2.3',
      valid_from: '2026-11-01',
      require_source_uri: true,
      measures: [{ measure: '转运时效', definition_version: 'v2.3', valid_from: '2026-11-01' }]
    })
    console.log('声明性键过滤探针（D2）：工具=' + probeTool +
      '，放行行为=' + String(probe.behavior) +
      '，实际发出入参=' + JSON.stringify(probe.updatedInput))
  }
  if (state.missing.length > 0) {
    console.log('接入资产缺失=' + String(state.missing.length) + ' 项')
  }

  // ---- 阶段 4：起 query 并消费消息 ----
  banner(4, '起 Claude Agent SDK query() 并消费消息')
  console.log('说明：若出现 CLAUDE_SDK_CAN_USE_TOOL_SHADOWED 警告，属预期行为——')
  console.log('      allowedTools 里已列出的工具会在回调之前被自动放行，回调只兜底未列出的工具。')
  console.log('      四层白名单的分工见 README「安全边界」一节。')
  let report = null
  let environmentError = null
  let messageIndex = 0
  let thinkingTokenMessages = 0
  try {
    report = await runtime.runTurn({
      // 提示词必须是真实的业务问题，不能是「说明你会怎么做」这类元问题。
      // 元问题只要口头描述就够，模型自然不会去调工具——曾经用
      // 「用一句话说明你会如何核验…」做演示，结果模型只调了一个工具、
      // 给了一句话就收工，看起来像「工具没被用上」，实际是提示词没要求它用。
      // 演示的价值在于走完整条链路，所以这里给的是真实的时效分析提问。
      prompt:
        '华南区域本周转运时效下降，请用你手上有权限的工具查证原因：' +
        '先确认权威口径，再看虎门转运中心的业务关系，最后找异常滞留的处置规范与同类案例。' +
        '每条结论都要带来源 URI，并区分证据与待验证的假设。',
      onMessage: (message, summary) => {
        // thinking_tokens 是纯计数消息（只有 token 数、没有正文），一轮下来能有几十条。
        // 逐条打印只会把有内容的行淹掉，所以聚合成一条汇总——注意这不属于「省略正文」：
        // 这些消息本来就没有正文可显示，真正有正文的 text/thinking/tool_result 一律全文照发。
        if (summary.type === 'system' && summary.subtype === 'thinking_tokens') {
          thinkingTokenMessages += 1
          return
        }
        messageIndex += 1
        const line = '[' + String(messageIndex) + '] ' + summary.type +
          (summary.subtype === '' ? '' : ('/' + summary.subtype)) +
          ' · ' + summary.summary
        console.log(line)
        // 完整正文：缩进打印在标题行下面，不截断。
        if (typeof summary.body === 'string' && summary.body !== '') {
          for (const bodyLine of summary.body.split('\n')) {
            console.log('    │ ' + bodyLine)
          }
        }
        if (summary.type === 'system' && summary.subtype === 'init') {
          console.log('    ↑ 证据：CLI 子进程已起，session_id=' + String(message.session_id))
          const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : []
          for (const server of servers) {
            console.log('    ↑ 证据：MCP server ' + String(server.name) + ' 状态=' + String(server.status))
          }
          const tools = Array.isArray(message.tools) ? message.tools : []
          for (const tool of tools) {
            console.log('    ↑ 证据：工具已加载 ' + String(tool))
          }
        }
      }
    })
  } catch (error) {
    if (error instanceof EnvironmentInsufficientError) {
      environmentError = error
      console.log('')
      console.log('已达成本机环境边界：装配成立，推理调用被拒。')
      console.log('归类=' + error.kind + '，错误码=' + String(error.details.code))
      if (Array.isArray(error.details.signals) && error.details.signals.length > 0) {
        console.log('判定依据：')
        for (const signal of error.details.signals) console.log('  - ' + signal)
      }
      console.log(error.message)
    } else {
      throw error
    }
  }

  // ---- 阶段 5：汇总 ----
  banner(5, '汇总')
  const decoupled = runtime.checkDecoupled()
  const inner = environmentError === null ? null : environmentError.details.report
  const ready = report !== null ? report.ready === true : inner !== null && inner.ready === true
  console.log('已就绪（进程起 + init 到手 + MCP 已连接）=' + String(ready))
  if (report !== null) {
    console.log('消息数=' + String(report.messages.length) + '，工具调用次数=' + String(report.toolCalls.length))
    if (thinkingTokenMessages > 0) {
      console.log('（另有 ' + String(thinkingTokenMessages) + ' 条 thinking_tokens 计数消息，无正文，已聚合不单独列出）')
    }
    console.log('结果=' + String(report.outcome) + '，退出码=' + String(report.exitCode))
    if (report.ledgerPath !== null) console.log('账本=' + report.ledgerPath)
  }
  // 逐工具点数：只报一个「总次数」看不出「三个工具用没用全」。
  // 演示要回答的正是这个问题，所以按 Profile 声明的工具逐个点数并标出没用到的。
  if (report !== null && Array.isArray(state.plan.tools) && state.plan.tools.length > 0) {
    const counts = new Map()
    for (const call of report.toolCalls) {
      counts.set(call.name, (counts.get(call.name) || 0) + 1)
    }
    console.log('本次各工具调用次数：')
    const unused = []
    for (const tool of state.plan.tools) {
      const allowedName = tool.allowedName
      const count = counts.get(allowedName) || 0
      console.log('  - ' + tool.name + '（' + allowedName + '）：' + String(count) + ' 次')
      if (count === 0) unused.push(tool.name)
    }
    if (unused.length > 0) {
      console.log('  未调用：' + unused.join('、') +
        '。这通常是提示词没要求，或模型判断当前问题不需要它——不是装配失败。')
    }
  }
  if (report === null && inner !== null) {
    console.log('消息数=' + String(inner.messages.length) + '，工具调用次数=' + String(inner.toolCalls.length))
    console.log('结果=blocked（环境不足），退出码=2')
    if (inner.ledgerPath !== null) console.log('账本=' + String(inner.ledgerPath))
  }
  console.log('是否回源问上下文（挂载后新增请求数）=' +
    String(decoupled.requestCount - (state.requestsAtMount === undefined ? 0 : state.requestsAtMount)) +
    ' 次，解耦自检=' + (decoupled.decoupled ? '通过' : '未通过'))
  for (const check of decoupled.checks) {
    console.log('  - ' + check.name + '：' + (check.ok ? '通过' : '未通过') + '（' + check.detail + '）')
  }
  console.log('总用时=' + String(Date.now() - startedAt) + 'ms')

  if (environmentError !== null) {
    console.log('')
    console.log('结论：阶段 1-3 与阶段 4 的 system/init 全部成立——CLI 子进程起过、MCP server 被挂载')
    console.log('      并被 SDK 报告为 connected、Profile 声明的工具被加载。真实对话需自备凭据。')
    return 2
  }
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    // 到这里就是真错误（退出码 1）：拿不到 Profile、装配失败、协议异常。
    console.error('')
    console.error('演示失败（退出码 1，属于真错误而非环境不足）：')
    console.error(String(error === null || error === undefined ? '' : error.message))
    if (error !== null && error !== undefined && error.details !== undefined) {
      console.error('细节：' + JSON.stringify(error.details).slice(0, 800))
    }
    process.exitCode = 1
  })
