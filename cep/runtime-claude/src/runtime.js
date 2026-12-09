/**
 * 运行时主体（runtime）：挂载一次、自持执行、把每一轮的事实留痕。
 *
 * 【本模块把四件事串起来】
 *   1. 挂载期取一次 Profile（profile-client），之后不再回源问上下文；
 *   2. 由 Profile 编出 system prompt 与接入计划（system-prompt、mcp-mount）；
 *   3. 用 Claude Agent SDK 的 query() 跑一轮，逐个消费消息并把工具调用摘要化；
 *   4. 把这一轮写进本地账本（manifest-ledger），供后续批量上报。
 *
 * 【为什么错误要分「环境不足」与「运行错误」两类】
 * 这两类失败的责任人不同，退出码也必须不同：环境不足（缺凭据、限额耗尽）需要人去
 * 补 ANTHROPIC_API_KEY 或换 base URL，重试一万次也不会成功；运行错误（协议不对、
 * 消息解析崩了）是代码问题，重试或改代码才有意义。把两者混成一个退出码 1，会让
 * CI 把「没配凭据」当成「代码坏了」，最终没人再认真看红灯。
 *
 * 【验收边界必须写进代码而不是只写进文档】
 * 本机没有有效的 Anthropic 凭据，真实对话会停在鉴权或限额这一步。因此本运行时的
 * 就绪判据是「进程起来了、system/init 拿到了、MCP server 挂上了且工具被加载了」，
 * 这三条都能在无凭据时拿到。runTurn 因此把「init 证据」单独留出来（evidence），
 * 而不是只看最终有没有自然语言回答——否则这套代码在无凭据环境下永远只能证明
 * 「跑失败」，证明不了「装配正确」。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { query } from '@anthropic-ai/claude-agent-sdk'

import { buildManifestRecord, createManifestLedger } from './manifest-ledger.js'
import { buildMountPlan, buildPermissionOptions, findMissingAssets } from './mcp-mount.js'
import { isoWithOffset } from './paths.js'
import { composeSystemPrompt } from './system-prompt.js'

/** 运行时标识，写进账本的 decisions.runtime。 */
export const RUNTIME_LABEL = 'cep-runtime-claude/1.0.0'

/**
 * 环境不足的信号清单。
 *
 * 为什么按「信号」而不是按 HTTP 状态码判：SDK 最终抛出的往往是一句人话
 * （Not logged in · Please run /login），状态码藏在 assistant 消息的 error 字段里，
 * 有时连那个字段都没有。三条来源都看，才能既识别 401 也识别 429，还不至于漏掉
 * 一句没带状态码的凭据缺失。
 */
export const ENVIRONMENT_ERROR_CODES = Object.freeze([
  'authentication_failed',
  'rate_limit',
  'billing_error',
  'invalid_request',
  'overloaded',
  'model_not_found',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'cloud_credential_error'
])

/** 文本里出现这些片段时，同样按环境不足处理。 */
const ENVIRONMENT_TEXT_PATTERNS = Object.freeze([
  'not logged in',
  'please run /login',
  'x-api-key',
  'invalid api key',
  'authentication',
  'unauthorized',
  'rate_limit',
  'rate limit',
  '429',
  'quota',
  'credit balance',
  'billing'
])

/**
 * 环境不足（缺凭据、限额耗尽）：需要人去补配置，重试无意义。
 *
 * 单独建类而不是给 Error 挂个标记：调用方要么按类判，要么按字符串判，只有前者
 * 在重构后仍然成立。演示脚本据此返回退出码 2。
 */
export class EnvironmentInsufficientError extends Error {
  /**
   * 参数:
   *   message: 中文说明（面向人，含补全方法）。
   *   details: { code, signals, remedy }。
   */
  constructor(message, details) {
    super(message)
    this.name = 'EnvironmentInsufficientError'
    this.kind = 'environment'
    this.details = details === undefined || details === null ? {} : details
  }
}

/** 运行错误（协议不符、消息解析失败、进程异常退出）。 */
export class RuntimeFailure extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'RuntimeFailure'
    this.kind = 'runtime'
    this.details = details === undefined || details === null ? {} : details
  }
}

/**
 * 把一次失败的信号归类。
 *
 * 参数:
 *   input.messages: 已经消费过的消息（用于取 assistant.error）。
 *   input.error: 迭代过程中抛出的异常（可缺省）。
 *   input.result: 最终 result 消息（可缺省）。
 *
 * 返回:
 *   { kind: 'environment'|'runtime', code, signals, message }
 */
export function classifyTurnFailure(input) {
  const source = input === null || input === undefined ? {} : input
  const messages = Array.isArray(source.messages) ? source.messages : []
  const signals = []

  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.type === 'assistant' && typeof message.error === 'string' && message.error !== '') {
      signals.push('assistant.error=' + message.error)
    }
    if (message.type === 'system' && message.subtype === 'init' && message.apiKeySource === 'none') {
      signals.push('init.apiKeySource=none')
    }
  }

  const result = source.result
  if (result !== null && result !== undefined && typeof result === 'object') {
    if (typeof result.subtype === 'string') signals.push('result.subtype=' + result.subtype)
    if (Array.isArray(result.errors)) {
      for (const text of result.errors) {
        if (typeof text === 'string' && text !== '') signals.push('result.errors=' + text)
      }
    }
  }

  if (source.error !== null && source.error !== undefined) {
    const text = String(source.error.message === undefined ? source.error : source.error.message)
    if (text !== '') signals.push('thrown=' + text)
  }

  const joined = signals.join('\n').toLowerCase()
  const byCode = ENVIRONMENT_ERROR_CODES.some((code) => joined.includes(code.toLowerCase()))
  const byText = ENVIRONMENT_TEXT_PATTERNS.some((pattern) => joined.includes(pattern))

  if (byCode || byText) {
    return {
      kind: 'environment',
      code: byCode
        ? ENVIRONMENT_ERROR_CODES.filter((code) => joined.includes(code.toLowerCase()))[0]
        : 'credential_or_quota',
      signals,
      message:
        '达到本机环境边界：SDK 已经起来并完成了挂载，但真实推理调用被拒（缺凭据或限额耗尽）。' +
        '这不是运行时的代码错误，重试不会成功。'
    }
  }

  // max_turns 是配置策略的正常终点，不是崩溃：模型把允许的轮次用完了。
  if (result !== null && result !== undefined && result.subtype === 'error_max_turns') {
    return { kind: 'runtime', code: 'max_turns', signals, message: '达到 maxTurns 上限，本轮被截断。' }
  }

  return {
    kind: 'runtime',
    code: 'runtime_failure',
    signals,
    message: '运行时自身失败：不是凭据问题，请按 signals 排查装配或协议。'
  }
}

/**
 * 把一条 SDK 消息压成一行摘要。
 *
 * 为什么不原样打印消息：assistant 消息里带完整 content 数组，一条就可能几千字符，
 * 演示脚本的五个阶段会被淹没。摘要只保留「这条消息说明发生了什么」所需的字段：
 * 类型、工具名、内容片段长度、错误码。
 * @param {object} message SDK 消息。
 * @returns {{type: string, subtype: string, toolCalls: Array<object>, summary: string}}
 */
/**
 * 从 tool_result 的 content 里取出纯文本。
 *
 * 为什么需要单独抽一个函数：content 的形态有三种——字符串、内容块数组、
 * 以及嵌套了 content 的对象。三种都真实存在（字符串来自简单工具，
 * 数组来自 MCP，嵌套来自带结构的工具），只处理其中一种就会把另外两种
 * 显示成空。而「显示成空」在演示里等于「这个工具没工作」，是最容易被
 * 误判成故障的形态。
 *
 * @param {unknown} content tool_result 的 content 字段。
 * @returns {string} 拼好的纯文本；取不到时为空字符串。
 */
function extractToolResultText(content) {
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const item of content) {
      const text = extractToolResultText(item)
      if (text !== '') parts.push(text)
    }
    return parts.join('\n')
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (content.content !== undefined) return extractToolResultText(content.content)
    return ''
  }
  return String(content)
}

/**
 * 把工具入参序列化成适合单行的紧凑 JSON。
 *
 * 不截断：入参本身就是「模型决定用哪一版口径」的直接证据
 * （例如 definition_version=v2.3），截掉它演示就证明不了口径被正确传递。
 * 只把换行压成空格，保证 summary 仍然可以一行一条地读。
 *
 * @param {object} input 工具入参。
 * @returns {string} 紧凑 JSON。
 */
function inlineJson(input) {
  if (input === null || input === undefined) return '{}'
  try {
    return JSON.stringify(input).replace(/\s+/g, ' ')
  } catch (error) {
    return '{}'
  }
}

export function summarizeMessage(message) {
  const type = typeof message?.type === 'string' ? message.type : 'unknown'
  const subtype = typeof message?.subtype === 'string' ? message.subtype : ''
  const toolCalls = []
  const bodies = []
  let text = ''

  if (type === 'system' && subtype === 'init') {
    const tools = Array.isArray(message.tools) ? message.tools : []
    const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : []
    const connected = servers.filter((item) => item !== null && item.status === 'connected').length
    text =
      'session=' + String(message.session_id) +
      '，model=' + String(message.model) +
      '，凭据来源=' + String(message.apiKeySource) +
      '，工具=' + String(tools.length) + ' 个' +
      '，MCP server=' + String(servers.length) + ' 个（已连接 ' + String(connected) + '）'
    if (tools.length > 0) text += '，工具清单=' + tools.slice(0, 8).join('、')
  } else if (type === 'assistant') {
    const content = Array.isArray(message.message?.content) ? message.message.content : []
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        const raw = block.text.trim()
        parts.push('文本(' + String(raw.length) + ' 字)')
        // 正文完整收进 body，不在 summary 里截断：演示的用处就是让人看到
        // 模型到底说了什么、引用了哪些来源。截成 120 字等于把证据链剪掉一半，
        // 只剩一句「它好像答了」。
        bodies.push(raw)
      } else if (block.type === 'tool_use') {
        const input = block.input !== null && typeof block.input === 'object' ? block.input : {}
        toolCalls.push({ name: String(block.name), inputKeys: Object.keys(input).sort() })
        // 入参只在 summary 里给一次：它不是长正文，重复进 body 只会让输出重复。
        parts.push('工具调用 ' + String(block.name) + '，参数=' + inlineJson(input))
      } else if (block.type === 'thinking') {
        const raw = typeof block.thinking === 'string' ? block.thinking.trim() : ''
        parts.push('思考段(' + String(raw.length) + ' 字)')
        // 思考正文同样完整给出：它会说明模型为什么选这个工具、为什么不选另一个，
        // 这恰恰是判断「上下文供给是否有效」最直接的证据。
        if (raw !== '') bodies.push(raw)
      }
    }
    if (typeof message.error === 'string' && message.error !== '') {
      parts.push('错误码=' + message.error)
    }
    text = parts.join('；')
  } else if (type === 'user') {
    const content = Array.isArray(message.message?.content) ? message.message.content : []
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'tool_result') {
        // content 的形态在 SDK 里不止一种：可以是字符串，也可以是内容块数组
        // （每块形如 { type: 'text', text: '...' }）。只按字符串取长度会让
        // 数组形态恒为 0，显示成「工具结果，长度=0」——看起来像工具没返回东西，
        // 实际数据好好地在里面。这是把「显示错误」伪装成「功能故障」的典型，
        // 排查时会把方向完全带偏。
        const extracted = extractToolResultText(block.content)
        parts.push(
          '工具结果' + (block.is_error === true ? '（失败）' : '') +
            '，长度=' + String(extracted.length)
        )
        // 证据全文照发：片段里的 source_uri、版本号、生效日期就是整条链路要证明的东西，
        // 把它们截掉，演示就只剩「取到了」三个字，无法验证口径是否真的锁住。
        if (extracted !== '') bodies.push(extracted)
      }
    }
    text = parts.join('；')
  } else if (type === 'result') {
    text =
      'subtype=' + subtype +
      '，is_error=' + String(message.is_error) +
      '，轮次=' + String(message.num_turns) +
      '，耗时=' + String(message.duration_ms) + 'ms' +
      (Array.isArray(message.errors) && message.errors.length > 0
        ? '，错误=' + message.errors.join('；').slice(0, 200)
        : '')
  } else if (type === 'stream_event') {
    text = '流式片段'
  }

  return { type, subtype, toolCalls, summary: text, body: bodies.join('\n\n') }
}

/**
 * 创建 Claude Agent SDK 运行时。
 *
 * 参数:
 *   options.scene: 场景名（必填）。
 *   options.cepBaseUrl: CEP 服务根地址（必填）。
 *   options.principal: 主体引用（必填）。
 *   options.scopes: 能力域 scope 列表。
 *   options.profileClient: 注入的 Profile 客户端（测试用）。
 *   options.fetchImpl / now / logger: 透传给 Profile 客户端。
 *   options.ledger: 注入的账本；传 null 关闭落账。
 *   options.claudeHome: 隔离 home。
 *   options.providerEnv: 注入给 Provider 进程的环境变量（不含宿主凭据）。
 *   options.model: 模型名，缺省交给 SDK 决定。
 *   options.maxTurns: 单轮最大轮次，缺省 4。
 *   options.cwd: 子进程工作目录，缺省 cep 代码根。
 *   options.queryImpl: 注入的 query（测试用）。
 *
 * 返回:
 *   运行时对象，见文件末尾的 return。
 */
export function createClaudeRuntime(options) {
  const settings = options === null || options === undefined ? {} : options
  const scene = typeof settings.scene === 'string' ? settings.scene.trim() : ''
  if (scene === '') {
    throw new TypeError('createClaudeRuntime 需要非空的 scene，例如 timeliness-analysis')
  }

  const logger =
    settings.logger === undefined || settings.logger === null
      ? {
          info: () => {},
          warn: (text) => {
            try {
              process.stderr.write('[cep-claude] 警告：' + String(text) + '\n')
            } catch {
              // 日志写不出去不影响主流程。
            }
          }
        }
      : settings.logger

  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const queryImpl = typeof settings.queryImpl === 'function' ? settings.queryImpl : query

  if (settings.profileClient === undefined || settings.profileClient === null) {
    throw new TypeError(
      'createClaudeRuntime 需要 profileClient：Profile 是运行时自持执行的唯一配置来源，' +
        '没有它就没有稳定段、没有工具约束，也就没有可执行的东西。'
    )
  }
  const profileClient = settings.profileClient

  const ledger =
    settings.ledger === undefined
      ? createManifestLedger({ home: settings.claudeHome, now })
      : settings.ledger

  /** 挂载状态。未挂载时 runTurn 直接拒绝，避免「拿着半套配置跑一轮」。 */
  let mountState = null

  /**
   * 挂载期：取一次 Profile，编出 system prompt 与接入计划。
   *
   * 参数:
   *   mountOptions.providerEnv: 覆盖创建时的 providerEnv。
   *
   * 返回:
   *   { profile, etag, source, stale, prompt, plan, permission, missing, mountCompletedAt }
   */
  async function mount(mountOptions) {
    const overlay = mountOptions === null || mountOptions === undefined ? {} : mountOptions
    const startedAt = now()
    const fetched = await profileClient.fetchProfile(scene)
    const plan = buildMountPlan(fetched.profile, {
      providerEnv: overlay.providerEnv === undefined ? settings.providerEnv : overlay.providerEnv
    })
    const prompt = composeSystemPrompt(fetched.profile, plan)
    const permission = buildPermissionOptions(plan)
    const missing = findMissingAssets(plan)
    const mountCompletedAt = now()

    for (const warning of plan.warnings) logger.warn(warning)
    for (const item of missing.missing) {
      logger.warn(
        '接入计划引用的本地资产不存在：' + item.kind + ' ' + item.path +
          '（来自 ' + item.toolName + '）。挂载仍然成立，但该能力在调用时必然失败。'
      )
    }

    mountState = {
      profile: fetched.profile,
      etag: fetched.etag,
      source: fetched.source,
      stale: fetched.stale === true,
      prompt,
      plan,
      permission,
      missing: missing.missing,
      mountCompletedAt,
      mountLatencyMs: mountCompletedAt - startedAt,
      requestsAtMount: Array.isArray(profileClient.requestLog)
        ? profileClient.requestLog.length
        : 0
    }
    return mountState
  }

  /** 取挂载状态；未挂载时抛错。 */
  function requireMount() {
    if (mountState === null) {
      throw new RuntimeError(
        '运行时尚未挂载：必须先调用 mount() 取到 Profile 与接入计划，再执行 runTurn()。' +
          '未挂载就执行，等于在没有稳定段与工具约束的情况下让模型自由作答。'
      )
    }
    return mountState
  }

  /**
   * 执行一轮。
   *
   * 参数:
   *   runOptions.prompt: 用户这一轮的问题（必填）。
   *   runOptions.maxTurns: 覆盖挂载时的 maxTurns。
   *   runOptions.signal: 外部中断信号。
   *   runOptions.onMessage: 每消费一条消息时的回调（演示脚本用它分阶段打印）。
   *   runOptions.nowMs: 注入时间源。
   *
   * 返回:
   *   { outcome, exitCode, messages, toolCalls, evidence, classification, ledgerPath, latencyMs }
   *
   * 异常:
   *   EnvironmentInsufficientError: 缺凭据或限额耗尽（调用方应按退出码 2 处理）。
   *   RuntimeFailure: 运行时自身失败。
   */
  async function runTurn(runOptions) {
    const run = runOptions === null || runOptions === undefined ? {} : runOptions
    const prompt = typeof run.prompt === 'string' ? run.prompt : ''
    if (prompt.trim() === '') {
      throw new RuntimeError('runTurn 需要非空的 prompt。')
    }
    const state = requireMount()

    const controller = new AbortController()
    if (run.signal !== undefined && run.signal !== null && typeof run.signal.addEventListener === 'function') {
      if (run.signal.aborted) controller.abort()
      else run.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }

    const maxTurns = Number.isFinite(run.maxTurns)
      ? run.maxTurns
      : Number.isFinite(settings.maxTurns)
        ? settings.maxTurns
        : 4

    const queryOptions = {
      // 稳定段就是宿主的 system prompt。用 custom 而不是 claude_code 预设：
      // 预设会把 Claude Code 的编码助手人格与自带工具说明一起塞进来，与一个只读
      // 业务分析场景的约束直接冲突。
      systemPrompt: { type: 'custom', prompt: state.prompt },
      mcpServers: state.plan.servers,
      tools: state.permission.tools,
      allowedTools: state.permission.allowedTools,
      disallowedTools: state.permission.disallowedTools,
      permissionMode: state.permission.permissionMode,
      canUseTool: state.permission.canUseTool,
      maxTurns,
      abortController: controller,
      // 关键：不加载宿主用户的 ~/.claude 与项目 .claude 设置。
      // 那些设置里可能有 hooks、额外 MCP server、CLAUDE.md，任何一项都会绕过本
      // 运行时的白名单——白名单只在「没有别的来源再加工具」时才是白名单。
      settingSources: [],
      cwd: typeof settings.cwd === 'string' && settings.cwd !== '' ? settings.cwd : undefined,
      model: typeof settings.model === 'string' && settings.model !== '' ? settings.model : undefined
    }

    const startedAt = now()
    const messages = []
    const toolCalls = []
    let initEvidence = null
    let finalResult = null
    let thrown = null

    try {
      for await (const message of queryImpl({ prompt, options: queryOptions })) {
        messages.push(message)
        const summary = summarizeMessage(message)
        if (message !== null && message.type === 'system' && message.subtype === 'init' && initEvidence === null) {
          initEvidence = {
            sessionId: message.session_id,
            model: message.model,
            apiKeySource: message.apiKeySource,
            tools: Array.isArray(message.tools) ? message.tools.slice() : [],
            mcpServers: Array.isArray(message.mcp_servers) ? message.mcp_servers.slice() : []
          }
        }
        for (const call of summary.toolCalls) toolCalls.push(call)
        if (message !== null && message.type === 'result') finalResult = message
        if (typeof run.onMessage === 'function') run.onMessage(message, summary)
      }
    } catch (error) {
      thrown = error
    }

    const latencyMs = now() - startedAt
    const toolResults = messages.filter(
      (message) =>
        message !== null &&
        message.type === 'user' &&
        Array.isArray(message.message?.content) &&
        message.message.content.some((block) => block !== null && typeof block === 'object' && block.type === 'tool_result')
    ).length

    const isError = thrown !== null || (finalResult !== null && finalResult.is_error === true)
    let outcome = 'success'
    let exitCode = 0
    let classification = null

    // 中断要最先判，不能落进「运行错误」。
    //
    // 中断是外部主动收回这一轮（用户取消、上层超时），不是运行时坏了。把它当成
    // RuntimeFailure 抛出去，调用方会去查代码，而正确处置是「记一笔 blocked 然后
    // 正常返回」。判据用 AbortController 自己的状态而不是异常类型：SDK 在不同中断
    // 路径上抛的东西并不统一（有时 AbortError，有时是一句普通 Error），但控制器
    // 的状态是确定的。
    const interrupted = controller.signal.aborted
    if (isError && interrupted) {
      classification = {
        kind: 'runtime',
        code: 'interrupted',
        signals: ['abortController.aborted=true'],
        message: '本轮被外部中断（AbortSignal 已触发），已停止消费消息并把这一轮记为 blocked。'
      }
      outcome = 'blocked'
      exitCode = 1
    } else if (isError) {
      classification = classifyTurnFailure({ messages, error: thrown, result: finalResult })
      if (classification.kind === 'environment') {
        outcome = 'blocked'
        exitCode = 2
      } else if (classification.code === 'max_turns') {
        outcome = 'degraded'
        exitCode = 1
      } else {
        outcome = 'blocked'
        exitCode = 1
      }
    }

    // 就绪判据与「这一轮有没有拿到回答」分开：无凭据时前者为真、后者为假。
    const ready =
      initEvidence !== null &&
      initEvidence.mcpServers.some((server) => server !== null && server.status === 'connected')

    const latency = {
      resolve: state.mountLatencyMs,
      route: 0,
      build: latencyMs
    }

    let ledgerPath = null
    if (ledger !== null && ledger !== undefined && typeof ledger.append === 'function') {
      const record = buildManifestRecord({
        profile: state.profile,
        scene,
        principal: settings.principal,
        resolvedBy: 'user_explicit',
        tools: Array.isArray(state.profile.tools) ? state.profile.tools : [],
        mount: {
          servers: Object.keys(state.plan.servers).sort(),
          mergedProviders: state.plan.mergedProviderIds.map((item) => item.providerIds.join('/')),
          channels: Array.from(
            new Set(
              (Array.isArray(state.profile.tools) ? state.profile.tools : [])
                .map((tool) => (tool !== null && typeof tool === 'object' ? tool.channel : null))
                .filter((item) => typeof item === 'string')
            )
          ).sort()
        },
        turns: { messages: messages.length, toolCalls: toolCalls.length, toolResults },
        outcome,
        error: classification === null
          ? null
          : { code: classification.code, kind: classification.kind, message: classification.message, signals: classification.signals },
        decisions: {
          profile_source: state.source,
          profile_stale: state.stale,
          ready,
          max_turns: maxTurns,
          denied_tool_attempts: state.permission.decisions.length
        },
        runtimeLabel: RUNTIME_LABEL,
        latency,
        nowMs: Number.isFinite(run.nowMs) ? run.nowMs : now()
      })
      const written = ledger.append(record)
      ledgerPath = written.path
    }

    const report = {
      outcome,
      exitCode,
      messages,
      toolCalls,
      toolResults,
      evidence: initEvidence,
      ready,
      classification,
      ledgerPath,
      latencyMs,
      result: finalResult
    }

    if (classification !== null) {
      if (classification.kind === 'environment') {
        throw new EnvironmentInsufficientError(
          classification.message + ' ' + describeRemedy(),
          {
            code: classification.code,
            signals: classification.signals,
            remedy: describeRemedy(),
            report
          }
        )
      }
      if (classification.code === 'max_turns' || classification.code === 'interrupted') {
        // 两者都是「这一轮正常结束了，只是没拿到想要的结果」：不抛错，把报告交回
        // 调用方，由它决定要不要再跑一轮。抛错会让上层把可控的收尾当成事故。
        return report
      }
      throw new RuntimeFailure(classification.message, { signals: classification.signals, report })
    }

    return report
  }

  /**
   * 就绪自检：断言「挂载之后不再回源问上下文」。
   *
   * 三条断言缺一不可：
   *   1. 挂载已完成，且 Profile 有 spec_hash（这次执行的依据可被指认）；
   *   2. 挂载完成之后没有任何新的 CEP 上下文请求（凭据：Profile 客户端的请求留痕）；
   *   3. 每个已挂载工具的约束都非空，即口径常量确实在本地，不必回源再查。
   * 只做第 1 条等于自证清白：代码里没有第二次调用，并不能证明运行时不会在某条
   * 分支上偷偷回源。因此第 2 条用请求日志说话，第 3 条用数据说话。
   *
   * 返回:
   *   { decoupled, checks: [{name, ok, detail}], requestCount }
   */
  function checkDecoupled() {
    const checks = []
    const state = mountState
    checks.push({
      name: 'mounted',
      ok: state !== null,
      detail: state === null ? '尚未挂载' : '挂载于 ' + isoWithOffset(state.mountCompletedAt)
    })
    checks.push({
      name: 'spec_hash_present',
      ok:
        state !== null &&
        typeof state.profile.spec_hash === 'string' &&
        state.profile.spec_hash !== '',
      detail: state === null ? '尚未挂载' : String(state.profile.spec_hash)
    })

    const requestLog = Array.isArray(profileClient.requestLog) ? profileClient.requestLog : []
    const afterMount = state === null
      ? requestLog
      : requestLog.filter((entry) => Number(entry.at) > state.mountCompletedAt)
    checks.push({
      name: 'no_context_refetch_after_mount',
      ok: state !== null && afterMount.length === 0,
      detail:
        state === null
          ? '尚未挂载'
          : '挂载后新增上下文请求 ' + String(afterMount.length) + ' 次（允许 0 次）'
    })

    const localizedTools = []
    if (state !== null) {
      for (const tool of Array.isArray(state.profile.tools) ? state.profile.tools : []) {
        if (tool === null || typeof tool !== 'object') continue
        const constraints = tool.constraints
        const hasConstraints =
          constraints !== null && typeof constraints === 'object' && Object.keys(constraints).length > 0
        if (!hasConstraints) localizedTools.push(String(tool.name))
      }
    }
    checks.push({
      name: 'constraints_localized',
      ok: state !== null && localizedTools.length === 0,
      detail:
        state === null
          ? '尚未挂载'
          : localizedTools.length === 0
            ? '全部工具的约束已随 Profile 下发'
            : '约束为空的工具：' + localizedTools.join('、')
    })

    const decoupled = checks.every((check) => check.ok)
    return { decoupled, checks, requestCount: requestLog.length }
  }

  /** 当前挂载摘要（供演示与诊断，不暴露内部可变对象）。 */
  function describeMount() {
    if (mountState === null) return null
    return {
      scene,
      specVersion: mountState.profile.spec_version,
      specHash: mountState.profile.spec_hash,
      ttlSeconds: mountState.profile.ttl_seconds,
      source: mountState.source,
      stale: mountState.stale,
      servers: Object.keys(mountState.plan.servers).sort(),
      allowedTools: mountState.plan.allowedTools.slice(),
      skills: mountState.plan.skills.length,
      cli: mountState.plan.cli.length,
      debug: mountState.plan.debug.length,
      missingAssets: mountState.missing.length
    }
  }

  return {
    mount,
    runTurn,
    checkDecoupled,
    describeMount,
    scene,
    profileClient,
    ledger,
    /** 已挂载时的接入计划（未挂载返回 null）。 */
    getMountPlan: () => (mountState === null ? null : mountState.plan),
    /** 已挂载时的 system prompt（未挂载返回空串）。 */
    getSystemPrompt: () => (mountState === null ? '' : mountState.prompt)
  }
}

/** 需要人补全凭据时的处置说明。 */
export function describeRemedy() {
  return (
    '补全方法：设置环境变量 ANTHROPIC_API_KEY（真实 Anthropic 凭据），' +
    '或设置 ANTHROPIC_BASE_URL 指向可用的兼容网关（此时通常还要一并设置 ' +
    'ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY）。' +
    '这两项都必须由使用者自备，本仓库不含任何凭据，也不会替你申请。'
  )
}

/** 运行时自身错误的统称（挂载顺序、参数错误等）。 */
export class RuntimeError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'RuntimeError'
    this.details = details === undefined || details === null ? {} : details
  }
}
