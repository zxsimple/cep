/**
 * 运行时主体（runtime）：挂载一次、自持执行、把每一轮的事实留痕。
 *
 * 本模块只做宿主接线：挂载期取一次 Profile 并编出接入计划与 system prompt；用
 * query() 跑一轮并逐个消费消息；把这一轮写进本地账本。Profile 的解释、接入计划的
 * 编译、账本字段与解耦判据都在 SDK 里，这里不重写。
 *
 * 【为什么错误要分「环境不足」与「运行错误」】
 * 责任人不同，退出码也必须不同：环境不足（缺凭据、限额耗尽）要人去补配置，重试
 * 一万次也不会成功；运行错误（协议不对、解析崩了）是代码问题。混成一个退出码会让
 * CI 把「没配凭据」当成「代码坏了」，最终没人再认真看红灯。
 *
 * 【就绪判据与「有没有答出来」必须分开】
 * 本机没有有效 Anthropic 凭据，真实对话会停在鉴权或限额那一步。因此就绪判据是
 * 「进程起来了、system/init 拿到了、MCP server 挂上了且工具被加载了」——这三条在
 * 无凭据时都能拿到；否则这套代码永远只能证明「跑失败」，证明不了「装配正确」。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { query } from '@anthropic-ai/claude-agent-sdk'

import { buildManifestRecord, createManifestLedger } from './manifest-ledger.js'
import { buildMountPlan, buildPermissionOptions, findMissingAssets } from './mcp-mount.js'
import { createSceneTracker } from './scene-tracker.js'
import { checkDecoupled as sdkCheckDecoupled, extractToolResultText, intentRulesOf, readCachedProfile } from './sdk.js'
import { composeSystemPrompt } from './system-prompt.js'

/** 运行时标识，写进账本的 decisions.runtime。 */
export const RUNTIME_LABEL = 'cep-runtime-claude/1.0.0'

/** 环境不足的错误码清单（凭据、限额、账户状态类）。 */
export const ENVIRONMENT_ERROR_CODES = Object.freeze([
  'authentication_failed', 'rate_limit', 'billing_error', 'invalid_request', 'overloaded',
  'model_not_found', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required',
  'cloud_credential_error'
])

/** 文本里出现这些片段时，同样按环境不足处理。 */
const ENVIRONMENT_TEXT_PATTERNS = Object.freeze([
  'not logged in', 'please run /login', 'x-api-key', 'invalid api key', 'authentication',
  'unauthorized', 'rate_limit', 'rate limit', '429', 'quota', 'credit balance', 'billing'
])

/**
 * 环境不足（缺凭据、限额耗尽）：需要人去补配置，重试无意义。演示脚本据此返回退出码 2。
 * 单独建类而不是给 Error 挂标记：按类判在重构后仍然成立，按字符串判不成立。
 */
export class EnvironmentInsufficientError extends Error {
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

/** 运行时自身错误的统称（挂载顺序、参数错误等）。 */
export class RuntimeError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'RuntimeError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/**
 * 把一次失败的信号归类。
 *
 * 为什么按「信号」而不是按状态码：SDK 抛出的往往是一句人话，状态码藏在 assistant
 * 消息的 error 字段里，有时连那个字段都没有。三条来源都看，才既认 401 也认 429。
 * @param {object} input {messages, error, result}。
 * @returns {{kind: string, code: string, signals: string[], message: string}}
 */
export function classifyTurnFailure(input) {
  const source = input === null || input === undefined ? {} : input
  const signals = []
  for (const message of Array.isArray(source.messages) ? source.messages : []) {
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
    for (const text of Array.isArray(result.errors) ? result.errors : []) {
      if (typeof text === 'string' && text !== '') signals.push('result.errors=' + text)
    }
  }
  if (source.error !== null && source.error !== undefined) {
    const text = String(source.error.message === undefined ? source.error : source.error.message)
    if (text !== '') signals.push('thrown=' + text)
  }

  const joined = signals.join('\n').toLowerCase()
  const byCode = ENVIRONMENT_ERROR_CODES.some((code) => joined.includes(code.toLowerCase()))
  if (byCode || ENVIRONMENT_TEXT_PATTERNS.some((pattern) => joined.includes(pattern))) {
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

// 取文本由 SDK 负责，见 extractToolResultText：DSH 的返回值、Claude 的 content 块数组、
// AgentScope 的 ToolChunk.content 块数组都由同一个函数处理。块数组当字符串取会得到长度 0，
// 这个坑三个宿主各踩过一次，因此实现只留 SDK 一处。

/** 把工具入参压成单行 JSON：口径版本就是「模型有没有正确传参」的直接证据，不截断。 */
function inlineJson(input) {
  if (input === null || input === undefined) return '{}'
  try {
    return JSON.stringify(input).replace(/\s+/g, ' ')
  } catch {
    return '{}'
  }
}

/**
 * 从一条 SDK 消息里取会话标识。
 *
 * 为什么两个来源都认：init 消息一定带 session_id，但异常收尾时 init 可能已经拿到而
 * result 没来；反过来续跑时 result 才是最权威的那条（resume 后 id 可能被 SDK 换掉）。
 * 取不到就返回 null，让调用方保留上一次的值，不拿空串把会话「清空」。
 * @param {object} message SDK 消息。
 * @returns {string|null} 会话标识或 null。
 */
function sessionIdOf(message) {
  if (message === null || message === undefined || typeof message !== 'object') return null
  const candidate = message.session_id
  return typeof candidate === 'string' && candidate !== '' ? candidate : null
}

/**
 * 把一条 SDK 消息压成一行摘要，正文完整放进 body。
 *
 * 摘要不说谎是硬要求：长度按真实字符数、正文不截断、空结果如实显示 0。
 * @param {object} message SDK 消息。
 * @returns {{type: string, subtype: string, toolCalls: object[], summary: string, body: string}}
 */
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
        // 正文完整进 body：截成 120 字等于把证据链剪掉一半，只剩「它好像答了」。
        bodies.push(raw)
      } else if (block.type === 'tool_use') {
        const input = block.input !== null && typeof block.input === 'object' ? block.input : {}
        toolCalls.push({ name: String(block.name), inputKeys: Object.keys(input).sort() })
        parts.push('工具调用 ' + String(block.name) + '，参数=' + inlineJson(input))
      } else if (block.type === 'thinking') {
        const raw = typeof block.thinking === 'string' ? block.thinking.trim() : ''
        parts.push('思考段(' + String(raw.length) + ' 字)')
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
      if (block.type !== 'tool_result') continue
      // 取文本由 SDK 负责，见 extractToolResultText（块数组按 type 为 text 的块拼接）。
      const extracted = extractToolResultText(block.content)
      parts.push('工具结果' + (block.is_error === true ? '（失败）' : '') + '，长度=' + String(extracted.length))
      if (extracted !== '') bodies.push(extracted)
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
 *   options.scene / cepBaseUrl / principal / scopes: 场景与主体信息。
 *   options.profileClient: 注入的 Profile 客户端（必填）。
 *   options.ledger: 注入的账本；传 null 关闭落账。
 *   options.claudeHome: 隔离 home（缓存与账本都落在它下面）。
 *   options.providerEnv: 注入给 Provider 进程的环境变量（不含宿主凭据）。
 *   options.model / maxTurns / cwd / queryImpl: 透传与测试注入。
 *
 * 返回:
 *   { mount, runTurn, checkDecoupled, scene, profileClient, ledger, getMountPlan, getSystemPrompt }
 */
export function createClaudeRuntime(options) {
  const settings = options === null || options === undefined ? {} : options
  const scene = typeof settings.scene === 'string' ? settings.scene.trim() : ''
  if (scene === '') throw new TypeError('createClaudeRuntime 需要非空的 scene，例如 timeliness-analysis')
  if (settings.profileClient === undefined || settings.profileClient === null) {
    throw new TypeError(
      'createClaudeRuntime 需要 profileClient：Profile 是运行时自持执行的唯一配置来源，' +
        '没有它就没有稳定段、没有工具约束，也就没有可执行的东西。'
    )
  }

  const logger = settings.logger === undefined || settings.logger === null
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
  const profileClient = settings.profileClient
  const ledger = settings.ledger === undefined
    ? createManifestLedger({ home: settings.claudeHome, now })
    : settings.ledger

  /** 挂载状态。未挂载时 runTurn 直接拒绝，避免「拿着半套配置跑一轮」。 */
  let mountState = null

  /**
   * 本会话当前实际生效的场景。与配置里的 scene 分开：配置给的是挂载期的初始场景，
   * 运行中可能按解析结果切换（见 switchScene），账本必须记实际生效的那个。
   */
  let activeScene = scene

  /** 本轮场景解析用的跟踪器：规则来自 Profile，会话记忆由它持有。挂载后才有。 */
  let tracker = null

  /** 挂载期生效的 Provider 环境变量（场景切换重建接入计划时必须用同一份）。 */
  let providerEnvInUse = settings.providerEnv

  /**
   * 本会话的 SDK 会话标识。第一轮从 init 或 result 消息里取到，之后每轮以 resume 传回去。
   *
   * 为什么必须自己持有：runTurn 每次都是一次新的 query()，不把 session_id 接回去，
   * 模型就看不到上一轮说过的话。Profile 的口径三键只能保证「不答错口径」，
   * 保证不了「接着上一句说」——追问「刚才那个 3.2 天是怎么算的」必然答不上。
   *
   * 为空表示本轮（或下一轮）开新会话。
   */
  let sessionId = null

  /**
   * 本轮任务文本，供 canUseTool 替换默认参数里的 {task} 占位符。
   *
   * 为什么用一个可变变量而不是参数：权限选项在挂载期建一次（canUseTool 是个闭包），
   * 而任务文本每轮都变。闭包没法重新绑定参数，只能让它读这个变量。
   * 挂载期它是空串，此时 {task} 无法替换，canUseTool 会丢弃这些默认值并告警。
   */
  let currentTask = ''

  /**
   * 用一份 Profile 编出挂载状态。
   *
   * 挂载期与「按本地缓存切场景」走同一条路径：接入计划、权限选项、system prompt 与
   * 缺失资产检查必须只有一份实现，否则切场景后会带着半套旧配置跑。
   * @param {object} profile 已校验的 Profile。
   * @param {object} meta 来源信息（etag、source、stale、completedAt、latencyMs、requestsAtMount）。
   * @returns {object} 挂载状态。
   */
  function compileState(profile, meta) {
    const plan = buildMountPlan(profile, { providerEnv: providerEnvInUse })
    const permission = buildPermissionOptions(plan, { getTask: () => currentTask })
    const missing = findMissingAssets(plan)
    for (const warning of plan.warnings) logger.warn(warning)
    for (const item of missing.missing) {
      logger.warn(
        '接入计划引用的本地资产不存在：' + item.kind + ' ' + item.path +
          '（来自 ' + item.toolName + '）。挂载仍然成立，但该能力在调用时必然失败。'
      )
    }
    mountState = {
      profile,
      etag: meta.etag === undefined ? null : meta.etag,
      source: meta.source,
      stale: meta.stale === true,
      prompt: composeSystemPrompt(profile, plan),
      plan,
      permission,
      missing: missing.missing,
      mountCompletedAt: meta.completedAt,
      mountLatencyMs: meta.latencyMs,
      requestsAtMount: meta.requestsAtMount
    }
    return mountState
  }

  /**
   * 按本地缓存的 Profile 切场景（不发任何网络请求）。
   *
   * 【为什么不静默重挂】切场景等于换掉 system prompt、工具白名单与权限，代价大且可能
   * 失败。取不到目标场景的 Profile（CEP 只编译了当前场景、本地也没有缓存）时若静默
   * 重挂，用户会以为换了场景、实际还在用旧口径——这比直接告警并按旧场景作答更坏。
   * 因此取不到就告警并保持当前场景，这一轮账本的 resolved_by 记 agent_default（沿用），
   * 而不是 intent_rules（命中）。
   * @param {string} target 解析出来的目标场景。
   * @returns {boolean} 是否真的切过去了。
   */
  function switchScene(target) {
    const cached = readCachedProfile({ cacheDir: profileClient.cacheDir, scene: target, logger })
    if (cached === null) {
      logger.warn(
        '本轮任务指向场景 ' + target + '，但与当前会话场景 ' + activeScene +
          ' 不同，且本地没有该场景的 Profile 缓存：不重挂，继续用当前场景作答。' +
          '要切到该场景，请按该场景重新挂载（或先让运行时不带该场景取一次 Profile 写入缓存）。'
      )
      return false
    }
    try {
      compileState(cached.profile, {
        etag: cached.etag,
        // 来源写成 cache：账本里必须能看出这一轮的口径来自本地缓存而不是刚校验过的服务端。
        source: 'cache',
        // 缓存没有在本轮被服务端校验过，因此按「未确认新鲜」记，不冒充已验证。
        stale: true,
        completedAt: now(),
        latencyMs: 0,
        requestsAtMount: mountState === null ? 0 : mountState.requestsAtMount
      })
    } catch (error) {
      logger.warn(
        '本地缓存的场景 ' + target + ' 无法编译成接入计划，保持当前场景 ' + activeScene +
          '：' + String(error === null || error === undefined ? '未知错误' : error.message)
      )
      return false
    }
    activeScene = target
    // 切场景必须开新会话：system prompt、工具白名单与口径常量全换了。把旧场景的
    // 对话历史带进新场景，等于让模型拿 A 场景的上下文回答 B 场景的问题，账本也会
    // 出现「同一会话两种口径」的记录，事后无法解释。
    sessionId = null
    logger.info(
      '已按本地缓存的 Profile 切换场景：' + target +
        '（缓存时刻 ' + String(cached.fetchedAt === null ? '未知' : cached.fetchedAt) + '）'
    )
    return true
  }

  async function mount(mountOptions) {
    const overlay = mountOptions === null || mountOptions === undefined ? {} : mountOptions
    const startedAt = now()
    if (overlay.providerEnv !== undefined) providerEnvInUse = overlay.providerEnv
    const fetched = await profileClient.fetchProfile(scene)
    const mountCompletedAt = now()

    const state = compileState(fetched.profile, {
      etag: fetched.etag,
      source: fetched.source,
      stale: fetched.stale === true,
      completedAt: mountCompletedAt,
      latencyMs: mountCompletedAt - startedAt,
      requestsAtMount: Array.isArray(profileClient.requestLog) ? profileClient.requestLog.length : 0
    })
    activeScene = scene
    // 重新挂载等于换一份上下文：上一轮留下的会话标识不再对应这套 system prompt 与
    // 工具白名单，必须丢掉，否则下一轮会拿旧会话去接新装配。
    sessionId = null
    // 规则只在这里读一次：从 Profile 取意图规则的知识收在 SDK 的 intentRulesOf 里，
    // 适配器不认识 intent_rules 这个字段名。
    tracker = createSceneTracker({
      rules: intentRulesOf(fetched.profile),
      defaultScene: scene,
      logger
    })
    return state
  }

  /**
   * 执行一轮。
   *
   * 参数: runOptions.prompt（必填）、maxTurns、signal、onMessage、nowMs、
   *       freshSession（为 true 时本轮开新会话，不续上一轮）。
   * 返回: { outcome, exitCode, messages, toolCalls, toolResults, evidence, ready,
   *         classification, ledgerPath, latencyMs, sessionId, result }
   * 异常: EnvironmentInsufficientError（按退出码 2 处置）、RuntimeFailure。
   */
  async function runTurn(runOptions) {
    const run = runOptions === null || runOptions === undefined ? {} : runOptions
    const prompt = typeof run.prompt === 'string' ? run.prompt : ''
    if (prompt.trim() === '') throw new RuntimeError('runTurn 需要非空的 prompt。')
    if (mountState === null) {
      throw new RuntimeError(
        '运行时尚未挂载：必须先调用 mount() 取到 Profile 与接入计划，再执行 runTurn()。' +
          '未挂载就执行，等于在没有稳定段与工具约束的情况下让模型自由作答。'
      )
    }
    // 供 canUseTool 替换 {task}：必须在 query() 之前设好，工具回调才拿得到。
    currentTask = prompt

    // 本轮场景：命中即采用、零命中沿用上一次。多轮对话里第三句往往不含任何关键词
    //（「那改善建议呢，按 SOP 该怎么做」），每轮重新判一次就会把它判成新场景。
    const resolution = tracker === null ? null : tracker.resolve(prompt)
    let switchBlocked = false
    if (resolution !== null && resolution.scene !== activeScene) {
      switchBlocked = switchScene(resolution.scene) === false
    }
    // 切换被拒时这一轮实际用的仍是原场景：账本记实际口径，不记愿望。
    const resolvedBy = switchBlocked || resolution === null ? 'agent_default' : resolution.resolvedBy
    const state = mountState

    // 续上一轮的会话：这是「运行后还能继续追问」的唯一开关。没有它，每轮都是
    // 全新会话，多轮只能靠 system prompt 重建口径，而非真正接着上一句说。
    // freshSession 是显式逃生口：要一次互不干扰的独立问答（批处理定时任务）时才用。
    //
    // 必须放在场景解析之后：switchScene 会清空 sessionId（换场景即换口径），
    // 若在解析之前读，切换的那一轮仍会带着旧场景的历史进新场景。
    const resumeSessionId = run.freshSession === true ? null : sessionId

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
      // 用 custom 而不是 claude_code 预设：预设会把编码助手人格与自带工具说明一起
      // 塞进来，与一个只读业务分析场景的约束直接冲突。
      systemPrompt: { type: 'custom', prompt: state.prompt },
      mcpServers: state.plan.servers,
      tools: state.permission.tools,
      allowedTools: state.permission.allowedTools,
      disallowedTools: state.permission.disallowedTools,
      permissionMode: state.permission.permissionMode,
      canUseTool: state.permission.canUseTool,
      maxTurns,
      abortController: controller,
      // 有上一轮会话就续上；首次运行或刚切过场景时不传，由 SDK 新分配。
      // 用展开而不是 resume: undefined：SDK 的 options 会被原样读，多一个键就多一处
      // 「到底有没有传」的歧义，也便于测试直接断言键是否存在。
      ...(resumeSessionId === null ? {} : { resume: resumeSessionId }),
      // 关键：不加载宿主用户的 ~/.claude 与项目 .claude 设置。那里可能有 hooks、
      // 额外 MCP server、CLAUDE.md，任何一项都会绕过本运行时的白名单。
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

    // 会话标识以 result 为准，退回 init：续跑成功后下一轮才能接上同一段历史。
    // 取不到就保留旧值——把会话「丢」比丢一轮更糟，下一轮会静默变成新会话。
    const observedSessionId = sessionIdOf(finalResult) ?? (initEvidence === null ? null : initEvidence.sessionId)
    if (observedSessionId !== null && typeof observedSessionId === 'string' && observedSessionId !== '') {
      sessionId = observedSessionId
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

    // 中断最先判，不能落进「运行错误」：中断是外部主动收回这一轮，不是运行时坏了。
    // 判据用控制器状态而不是异常类型——SDK 在不同中断路径上抛的东西并不统一。
    if (isError && controller.signal.aborted) {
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

    let ledgerPath = null
    if (ledger !== null && ledger !== undefined && typeof ledger.append === 'function') {
      const record = buildManifestRecord({
        profile: state.profile,
        scene: activeScene,
        principal: settings.principal,
        resolvedBy,
        tools: Array.isArray(state.profile.tools) ? state.profile.tools : [],
        mount: {
          servers: Object.keys(state.plan.servers).sort(),
          mergedProviders: state.plan.mergedProviderIds.map((item) => item.providerIds.join('/')),
          channels: Array.isArray(state.plan.channels) ? state.plan.channels.slice().sort() : []
        },
        turns: { messages: messages.length, toolCalls: toolCalls.length, toolResults },
        outcome,
        error: classification === null
          ? null
          : {
              code: classification.code,
              kind: classification.kind,
              message: classification.message,
              signals: classification.signals
            },
        decisions: {
          profile_source: state.source,
          profile_stale: state.stale,
          ready,
          max_turns: maxTurns,
          denied_tool_attempts: state.permission.decisions.length,
          // 场景判定过程留痕：命中规则是 intent_rules，沿用与配置兜底都是 agent_default。
          // switch_blocked 表示「解析出了别的场景，但取不到它的 Profile，于是没切」。
          resolution: resolution === null
            ? null
            : {
                reason: resolution.reason,
                rule_id: resolution.ruleId,
                keywords: resolution.keywords,
                entities: resolution.entities,
                requested_scene: resolution.scene,
                switch_blocked: switchBlocked
              }
        },
        runtimeLabel: RUNTIME_LABEL,
        latency: { resolve: state.mountLatencyMs, route: 0, build: latencyMs },
        nowMs: Number.isFinite(run.nowMs) ? run.nowMs : now()
      })
      ledgerPath = ledger.append(record).path
    }

    const report = {
      outcome, exitCode, messages, toolCalls, toolResults,
      evidence: initEvidence, ready, classification, ledgerPath, latencyMs,
      // 交回会话标识：调用方要自己接下一轮（跨进程续跑）或排查「历史到底接没接上」时，
      // 这是唯一能拿去 resume 的东西，藏在闭包里等于用不上。
      sessionId,
      result: finalResult
    }

    if (classification !== null) {
      if (classification.kind === 'environment') {
        throw new EnvironmentInsufficientError(classification.message + ' ' + describeRemedy(), {
          code: classification.code,
          signals: classification.signals,
          remedy: describeRemedy(),
          report
        })
      }
      if (classification.code === 'max_turns' || classification.code === 'interrupted') {
        // 两者都是「这一轮正常结束了，只是没拿到想要的结果」：不抛错，把报告交回调用方。
        return report
      }
      throw new RuntimeFailure(classification.message, { signals: classification.signals, report })
    }

    return report
  }

  /**
   * 就绪自检：四项判据（挂载状态、口径摘要、挂载后的请求数、约束是否本地化）由 SDK
   * 统一实现，这里只交出它能读到的两个事实，避免两个 Runtime 各有一套「已解耦」定义。
   * @returns {{decoupled: boolean, checks: object[], requestCount: number}}
   */
  function checkDecoupled() {
    return sdkCheckDecoupled({ mountState, profileClient })
  }

  return {
    mount,
    runTurn,
    checkDecoupled,
    scene,
    profileClient,
    ledger,
    getMountPlan: () => (mountState === null ? null : mountState.plan),
    getSystemPrompt: () => (mountState === null ? '' : mountState.prompt),
    getSessionId: () => sessionId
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
