/**
 * MCP 通道（channels/mcp）：用宿主自己的原生能力接入 Provider，而不是让 CEP 代为取数。
 *
 * 【本模块在能力供给里扮演什么角色】
 * 改造前 CEP 把 Provider 当成一个 HTTP 端点来代理（POST /v1/providers/{id}/read），
 * 运行时只负责发请求、收片段。那意味着「怎么接 Provider」这件事仍然锁在 CEP 里：
 * 换个 Provider、换个传输、换个鉴权方式，都要改 CEP。改造后 Profile 下发的是
 * 接入方式本身（channel=mcp 加 channel_config：启动什么命令、走什么传输），
 * 由运行时在自己的进程里把 MCP 服务端拉起来、按协议调它的工具。
 *
 * 这个区别不是实现细节，是能力边界：
 *   代取数据：CEP 知道你的问题，Provider 只认 CEP；
 *   给接入方式：运行时直连 Provider，Provider 按自己的 ACL 判权。
 * 因此本通道内不出现任何 CEP 凭据——见 provider-client 里关于 capability token
 * 只在 channel=http 生效的说明。
 *
 * 【为什么自己实现最小 MCP 客户端，不引依赖】
 * 本仓库 Runtime 是零依赖的硬约束：它要能被任意宿主以「一个目录」挂起来，多一个
 * 依赖就多一份装不上的风险，而装不上时的失败形态是整个 profile 起不来。MCP 的
 * stdio 传输恰好足够简单：一行一个 JSON-RPC 帧（NDJSON），换行即帧边界。
 * 本模块只实现客户端真正会用到的方法：initialize、notifications/initialized、
 * tools/list、tools/call、ping，外加关闭时的 shutdown。
 * 帧逻辑的思路来自 mcp-server/src/mcp-protocol.js（同仓库的服务端实现），
 * 但刻意不 import 它：服务端与客户端是两个方向，共享代码会让「谁依赖谁」变糊，
 * 也会让 Runtime 多一条指向 mcp-server 目录的耦合。
 *
 * 【stdout 是协议流，不是日志流】
 * 子进程的 stdout 每一行都必须是一个完整 JSON-RPC 对象。现实里第三方 MCP 服务端
 * 常把调试日志写到 stdout（这是该协议最常见的故障）：如果解析失败就把整条连接
 * 判死，一次无关紧要的日志就会让一个本来可用的 Provider 永久不可用。因此本模块的
 * 处置是：非 JSON 行记入诊断（badLines）并告警，连接继续可用。
 *
 * 【连接复用与崩溃恢复】
 * 同一个 MCP 服务端通常被多个 Provider、多个工具共用（当前 Profile 的三个工具
 * 全部指向同一个 mcp-server）。每次调用都 spawn 一个新进程既慢又会把 Provider 侧
 * 的会话状态打散，因此本模块按「服务端描述」在模块级注册表里复用连接：同样的
 * command/args/cwd/url 只起一个进程。注册表带引用计数，谁 close 只减自己那一条，
 * 归零才真正关闭进程。
 * 崩溃恢复的口径是「自愈而不是永久失效」：每次 invoke 前检查子进程是否已退出，
 * 已退出就把这条连接标记为死亡并重新拉起、重新 initialize、重新 tools/list。
 * 一次崩溃只影响那一次调用，不能让它把这个 Provider 永久摘掉。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录，用于推导仓库根与运行时根（禁止写死绝对路径）。 */
const CHANNELS_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * root_hint 到目录的映射。
 *
 * Profile 的 channel_config 里给的是 root_hint（例如 cep），不是绝对路径——
 * 这是有意的：编译产物要能跨机器搬走。运行时据此把相对路径锚定到自己的仓库根，
 * 从而既不写死绝对路径，也不依赖调用方的当前工作目录。
 */
const ROOT_HINTS = Object.freeze({
  cep: join(CHANNELS_DIR, '..', '..', '..'),
  cep_code: join(CHANNELS_DIR, '..', '..', '..'),
  runtime: join(CHANNELS_DIR, '..', '..')
})

/** 默认协商版本：2024-11-05 是当前生态里接受度最广的一版。 */
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

/** 客户端身份，出现在 initialize 请求的 clientInfo 里。 */
export const CLIENT_INFO = Object.freeze({
  name: 'cep-runtime-mcp-client',
  version: '0.1.0'
})

/** 本客户端声明具备的能力：不声明资源、提示词、采样，避免服务端发来我们答不了的反向请求。 */
const CLIENT_CAPABILITIES = Object.freeze({ roots: { listChanged: false }, sampling: {} })

/** JSON-RPC 版本号。 */
const JSONRPC_VERSION = '2.0'

/** 关闭时等待子进程退出的默认上限；超时即 kill，不让关停流程无限挂住。 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000

/** 单次协议请求（含 initialize）的默认上限。 */
const DEFAULT_CALL_TIMEOUT_MS = 15000

/**
 * MCP 通道错误基类。
 *
 * 单独一个类而不是直接抛 Error：上层要能区分「通道没接通」（配置或环境问题）与
 * 「工具跑了但报错」（业务问题），两者的处置完全不同——前者要人去改配置，
 * 后者模型可以换个参数重试。
 */
export class McpChannelError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'McpChannelError'
    this.channel = 'mcp'
    this.details = details === undefined ? {} : details
  }
}

/** 配置类失败：缺命令、未知传输、root_hint 不认识。 */
export class McpConfigError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpConfigError'
  }
}

/** 连接类失败：spawn 失败、握手失败、进程中途退出、请求超时。 */
export class McpTransportError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpTransportError'
  }
}

/** 工具类失败：工具名不存在、必填参数缺失、服务端回 isError。 */
export class McpToolError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpToolError'
  }
}

/** 判断一个值是不是「非空字符串」。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 把任意抛出物渲染成一句话。 */
function describeCause(cause) {
  if (cause instanceof Error) return cause.name + '：' + cause.message
  return String(cause)
}

/**
 * 解析 root_hint 到绝对目录。
 *
 * @param {string|null} hint Profile 声明的根提示。
 * @param {string|null} override 调用方显式指定的根（测试与特殊部署用）。
 * @returns {string} 绝对目录。
 * @throws {McpConfigError} 提示不认识且没有显式覆盖时抛出。
 */
export function resolveRoot(hint, override) {
  if (isNonEmptyString(override)) return override
  const key = typeof hint === 'string' ? hint.trim() : ''
  if (key === '') return ROOT_HINTS.cep
  if (Object.hasOwn(ROOT_HINTS, key)) return ROOT_HINTS[key]
  throw new McpConfigError(
    'MCP 通道不认识 root_hint ' + JSON.stringify(key) + '：' +
      '可用的取值是 ' + Object.keys(ROOT_HINTS).join('、') + '。' +
      'root_hint 用来把 channel_config 里的相对路径锚定到某个仓库根，认不出来就无法确定要启动哪个程序。'
  )
}

/**
 * 把 channel_config 归一化成一份可缓存的「服务端描述」。
 *
 * 归一化的意义是让连接复用有稳定的键：同一份描述只对应一个子进程。
 * 键里刻意包含 cwd 与 env 的关键项——同样的命令在不同工作目录或不同 CEP 地址下
 * 是两个不同的服务端，复用一个进程会串味。
 *
 * @param {object} channelConfig Profile 下发的接入描述。
 * @param {object} options 额外选项：rootOverride、env、timeoutMs、protocolVersion。
 * @returns {object} 归一化描述。
 * @throws {McpConfigError} 形态不合法时抛出。
 */
export function normalizeServerConfig(channelConfig, options) {
  const config = channelConfig === null || channelConfig === undefined ? {} : channelConfig
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new McpConfigError('MCP 通道的 channel_config 必须是对象，收到 ' + JSON.stringify(typeof config) + '。')
  }
  const settings = options === null || options === undefined ? {} : options

  const transport = typeof config.transport === 'string' && config.transport.trim() !== ''
    ? config.transport.trim()
    : 'stdio'
  if (transport !== 'stdio' && transport !== 'http') {
    throw new McpConfigError(
      'MCP 通道只支持 stdio 与 http 两种传输，Profile 声明的是 ' + JSON.stringify(transport) +
        '。传输方式认不出来就无法确定怎么与 Provider 建立连接。'
    )
  }

  const extraEnv = config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env)
    ? config.env
    : {}
  const overrideEnv = settings.env !== null && typeof settings.env === 'object' ? settings.env : {}
  // 合并顺序：进程环境 → Profile 声明 → 调用方注入。后面的覆盖前面的，
  // 这样 Provider 的接入参数可以只在 Profile 里改，不必改运行时。
  const env = { ...process.env, ...extraEnv, ...overrideEnv }

  const protocolVersion = isNonEmptyString(config.protocol_version)
    ? config.protocol_version.trim()
    : DEFAULT_PROTOCOL_VERSION

  const timeoutMs = Number.isFinite(settings.timeoutMs)
    ? settings.timeoutMs
    : Number.isFinite(config.timeout_ms)
      ? config.timeout_ms
      : DEFAULT_CALL_TIMEOUT_MS

  if (transport === 'http') {
    const url = typeof config.url === 'string' ? config.url.trim() : ''
    if (url === '') {
      throw new McpConfigError('MCP 通道的 http 传输需要 channel_config.url（MCP 端点地址），当前为空。')
    }
    const headers = config.headers !== null && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? config.headers
      : {}
    return {
      transport: 'http',
      url,
      headers,
      protocolVersion,
      timeoutMs,
      env,
      key: 'http|' + url
    }
  }

  const command = typeof config.command === 'string' ? config.command.trim() : ''
  if (command === '') {
    throw new McpConfigError('MCP 通道的 stdio 传输需要 channel_config.command（要启动的程序），当前为空。')
  }
  const root = resolveRoot(config.root_hint, settings.rootOverride)

  const rawArgs = Array.isArray(config.args) ? config.args : []
  const args = rawArgs
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => (isAbsolute(item) ? item : join(root, item)))

  // 工作目录：显式声明优先，否则用锚定的仓库根。子进程的相对路径与相对导入都以它为基准。
  const declaredCwd = typeof config.cwd === 'string' && config.cwd.trim() !== '' ? config.cwd.trim() : null
  const cwd = declaredCwd === null
    ? root
    : isAbsolute(declaredCwd)
      ? declaredCwd
      : join(root, declaredCwd)

  // 命令为 node 时换成当前进程的可执行文件：宿主装载 Runtime 的方式五花八门，
  // 子进程的 PATH 里不一定有 node，而运行本代码的进程自身一定就是一个 node。
  const resolvedCommand =
    command === 'node' || command === 'nodejs' ? process.execPath : command

  return {
    transport: 'stdio',
    command: resolvedCommand,
    commandText: command,
    args,
    cwd,
    env,
    protocolVersion,
    timeoutMs,
    key: ['stdio', resolvedCommand, args.join('\u0000'), cwd, env.CEP_BASE_URL === undefined ? '' : String(env.CEP_BASE_URL)].join('|')
  }
}

/**
 * 解析一段 MCP tools/call 返回的文本，还原成结构化片段。
 *
 * 【为什么要解析文本】
 * MCP 的 CallToolResult 只保证 content 里是若干 { type: 'text', text } 块，
 * 结构化的证据清单落在文本里（本仓库的 cep-mcp-server 就是这么渲染的，格式见
 * mcp-server/src/tools.js 的 renderFragment 与 renderInvocation）。运行时的内部
 * 结构是 fragments/filteredOut/warnings，因此这里必须把文本解回结构，否则
 * 「来源」会退化成一段没人能核对的散文。
 *
 * 解析顺序：
 *   1. 若服务端给了 structuredContent.fragments（协议里可选），直接用，不再解析文本；
 *   2. 否则按证据块解析：每块首行是「序号. [来源 ... | 版本 ... | 生效 ...]」，
 *      随后是缩进正文；
 *   3. 一块都认不出来时，把整段文本作为一条无来源的片段保留——
 *      宁可少解析，也不能把 Provider 真的返回过的内容丢掉。
 *
 * @param {string} text 工具返回的文本。
 * @returns {{fragments: object[], filteredOut: number, warnings: string[], header: object|null}} 解析结果。
 */
export function parseEvidenceText(text) {
  const source = typeof text === 'string' ? text : ''
  const lines = source.split('\n')
  const fragments = []
  const warnings = []
  let filteredOut = 0
  let header = null
  let current = null

  for (const line of lines) {
    const blockMatch = /^(\d+)\.\s+(?:\[不可信证据\])?\[来源\s+(.+?)\s*\|\s*版本\s+(.+?)\s*\|\s*生效\s+(.+?)\]$/.exec(line)
    if (blockMatch !== null) {
      current = {
        fragment_id: 'mcp-fragment-' + blockMatch[1],
        source_uri: blockMatch[2],
        version: blockMatch[3],
        valid_from: blockMatch[4],
        taint: line.includes('[不可信证据]'),
        content: ''
      }
      fragments.push(current)
      continue
    }

    const headerMatch = /^取数结果：provider=(.*?)，用途=(.*?)，耗时\s*(\d+)\s*ms，返回\s*(\d+)\s*条证据$/.exec(line)
    if (headerMatch !== null) {
      header = {
        providerId: headerMatch[1],
        purpose: headerMatch[2],
        latencyMs: Number(headerMatch[3]),
        fragmentCount: Number(headerMatch[4])
      }
      current = null
      continue
    }

    const filteredMatch = /^另有\s*(\d+)\s*条因数据级授权被 Provider 过滤$/.exec(line)
    if (filteredMatch !== null) {
      filteredOut = Number(filteredMatch[1])
      current = null
      continue
    }

    const warnMatch = /^告警：(.*)$/.exec(line)
    if (warnMatch !== null) {
      for (const part of warnMatch[1].split('；')) {
        const item = part.trim()
        if (item !== '') warnings.push(item)
      }
      current = null
      continue
    }

    if (current !== null) {
      // 证据正文固定带三个空格缩进；去掉缩进保留原文其余部分（含行内空格）。
      current.content = current.content === ''
        ? line.replace(/^\s{1,4}/, '')
        : current.content + '\n' + line.replace(/^\s{1,4}/, '')
    }
  }

  for (const fragment of fragments) {
    fragment.content = fragment.content.trim()
  }

  if (fragments.length === 0 && source.trim() !== '') {
    return {
      fragments: [{ fragment_id: 'mcp-text-1', content: source.trim(), source_uri: undefined }],
      filteredOut,
      warnings,
      header
    }
  }

  return { fragments, filteredOut, warnings, header }
}

/**
 * 把一份 MCP CallToolResult 转成运行时的内部结构。
 *
 * @param {object} result JSON-RPC 的 result。
 * @param {number} latencyMs 本次调用的实测耗时。
 * @returns {{fragments: object[], filteredOut: number, warnings: string[], latencyMs: number}} 内部结构。
 */
export function toInternalResult(result, latencyMs) {
  const safe = result !== null && typeof result === 'object' ? result : {}
  const measured = Number.isFinite(latencyMs) ? latencyMs : 0

  // 1. 结构化内容优先：协议里 structuredContent 是可选的，有就说明服务端已经
  //    把证据拆好了，不该再拿文本解析去猜一遍。
  const structured = safe.structuredContent
  if (structured !== null && typeof structured === 'object' && Array.isArray(structured.fragments)) {
    return {
      fragments: structured.fragments,
      filteredOut: typeof structured.filteredOut === 'number' ? structured.filteredOut : 0,
      warnings: Array.isArray(structured.warnings) ? structured.warnings : [],
      latencyMs: measured
    }
  }

  // 2. 文本内容：逐个 content 块解析，多块结果合并。
  const content = Array.isArray(safe.content) ? safe.content : []
  const merged = { fragments: [], filteredOut: 0, warnings: [] }
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') {
      // 图片、资源等非文本块不进 fragments：内部结构只承载可引用的文本证据。
      continue
    }
    const parsed = parseEvidenceText(block.text)
    merged.fragments.push(...parsed.fragments)
    merged.filteredOut += parsed.filteredOut
    merged.warnings.push(...parsed.warnings)
  }

  return { ...merged, latencyMs: measured }
}

/**
 * 从工具声明里挑出本工具接受的参数，并补齐缺省值。
 *
 * 【为什么要按 schema 过滤】
 * 调用方手里是 Profile 固化的 constraints，它比单个工具的入参更宽（同一份
 * constraints 会同时下发给多个工具，里面还有 require_source_uri、measures 这类
 * 给 CEP 看的字段）。MCP 服务端的 inputSchema 通常声明 additionalProperties=false，
 * 把整个 constraints 原样塞进去会被判非法。因此按 inputSchema.properties 取交集。
 *
 * @param {object} inputSchema 工具的 inputSchema。
 * @param {object} args 候选参数。
 * @param {object} defaults channel_config 里声明的缺省参数。
 * @returns {{args: object, dropped: string[], missing: string[]}} 过滤结果。
 */
export function selectArguments(inputSchema, args, defaults) {
  const schema = inputSchema !== null && typeof inputSchema === 'object' ? inputSchema : {}
  const properties = schema.properties !== null && typeof schema.properties === 'object' ? schema.properties : null
  const required = Array.isArray(schema.required) ? schema.required.filter((item) => typeof item === 'string') : []
  const candidate = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const fallback = defaults !== null && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {}

  const selected = {}
  const dropped = []
  for (const [key, value] of Object.entries(candidate)) {
    if (value === undefined) continue
    if (properties !== null && !Object.hasOwn(properties, key)) {
      dropped.push(key)
      continue
    }
    selected[key] = value
  }

  for (const key of required) {
    if (selected[key] !== undefined) continue
    if (fallback[key] !== undefined) {
      selected[key] = fallback[key]
    }
  }

  const missing = required.filter((key) => selected[key] === undefined)
  return { args: selected, dropped, missing }
}

/**
 * 建立一条 stdio 连接（内部使用，外部通过 create 拿通道）。
 */
function openStdioConnection(descriptor, logger, diagnostics) {
  const pending = new Map()
  let requestId = 0
  let closed = false
  let toolsCache = null
  let initResult = null
  let child = null

  const record = (kind, detail) => {
    diagnostics.events.push({ kind, detail, at: Date.now() })
  }

  const failPending = (error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(error)
    }
  }

  const child0 = spawn(descriptor.command, descriptor.args, {
    cwd: descriptor.cwd,
    env: descriptor.env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child = child0

  record('spawn', {
    command: descriptor.command,
    args: descriptor.args.slice(),
    cwd: descriptor.cwd,
    pid: child0.pid === undefined ? null : child0.pid
  })

  // stderr 全部进诊断：它是服务端唯一被允许的诊断出口，丢了就没法排查。
  const stderrLines = []
  if (child0.stderr !== null) {
    const stderrReader = createInterface({ input: child0.stderr })
    stderrReader.on('line', (line) => {
      stderrLines.push(line)
      if (stderrLines.length > 200) stderrLines.shift()
      diagnostics.stderr.push(line)
      if (logger !== null) logger.info('MCP 子进程 stderr：' + line)
    })
  }

  const settle = (message) => {
    const id = message.id
    const entry = pending.get(id)
    if (entry === undefined) {
      // 未登记的 id：服务端可能回过期响应或自说自话，记一笔不崩。
      diagnostics.unmatchedResponses.push(message)
      return
    }
    clearTimeout(entry.timer)
    pending.delete(id)
    if (message.error !== undefined && message.error !== null) {
      const error = message.error
      // 只记错误码与方法，不记整帧：错误帧里可能有服务端附的上下文，
      // 诊断的价值在「哪个方法错了」，不在把整份响应复制一遍。
      record('error-response', { id, method: entry.method, code: error.code })
      entry.reject(
        new McpTransportError(
          'MCP 服务端返回协议错误 [' + String(error.code) + ']：' + String(error.message) +
            '（本次调用方法 ' + entry.method + '）',
          { code: error.code, method: entry.method }
        )
      )
      return
    }
    const result = message.result === undefined ? {} : message.result
    // 响应帧也留一条诊断（只记形态，不记正文）：排障时要能回答「哪一帧回来了」，
    // 而正文已经在 fragments 里，重复记一份只会让诊断越读越长。
    record('response', {
      id,
      method: entry.method,
      keys: result !== null && typeof result === 'object' ? Object.keys(result) : [],
      isError: result !== null && typeof result === 'object' && result.isError === true
    })
    entry.resolve(result)
  }

  /** 处理服务端发来的反向请求：本客户端声明了哪些能力就答哪些，其余明确拒绝。 */
  const handleServerRequest = (message) => {
    record('server-request', message.method)
    let result = null
    let error = null
    if (message.method === 'ping') {
      result = {}
    } else if (message.method === 'roots/list') {
      result = { roots: [] }
    } else {
      // 明确回 Method not found 而不是干脆不理：不理会让服务端一直等这个 id，
      // 它的内部状态就卡住了，表现出来是「后面所有调用都超时」。
      error = { code: -32601, message: '客户端不支持反向请求：' + String(message.method) }
    }
    writeFrame(error === null
      ? { jsonrpc: JSONRPC_VERSION, id: message.id, result }
      : { jsonrpc: JSONRPC_VERSION, id: message.id, error })
  }

  const stdoutReader = createInterface({ input: child0.stdout })
  stdoutReader.on('line', (line) => {
    if (line.trim() === '') return
    let message
    try {
      message = JSON.parse(line)
    } catch (cause) {
      // 非 JSON 行：记入诊断并告警，绝不让它掀翻整条连接。
      diagnostics.badLines.push(line)
      record('bad-line', line.slice(0, 200))
      if (logger !== null) {
        logger.warn(
          'MCP 通道在 stdout 读到非协议行，已记入诊断并继续（服务端应把日志写到 stderr）：' +
            line.slice(0, 200)
        )
      }
      return
    }

    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      diagnostics.badLines.push(line)
      return
    }

    // 有 method 的是服务端发来的请求或通知；只有 id 的才是我们请求的响应。
    if (typeof message.method === 'string') {
      const isNotification = message.id === undefined || message.id === null
      if (isNotification) {
        record('notification', message.method)
        return
      }
      handleServerRequest(message)
      return
    }

    settle(message)
  })

  const writeFrame = (message) => {
    if (closed === true || child0.stdin === null) {
      throw new McpTransportError('MCP 子进程 stdin 已关闭，无法发送 ' + String(message.method || 'response') + '。')
    }
    try {
      child0.stdin.write(JSON.stringify(message) + '\n')
    } catch (cause) {
      throw new McpTransportError('写 MCP 帧失败：' + describeCause(cause))
    }
  }

  const exitInfo = { code: null, signal: null }
  child0.on('exit', (code, signal) => {
    exitInfo.code = code
    exitInfo.signal = signal
    record('exit', { code, signal })
    toolsCache = null
    failPending(
      new McpTransportError(
        'MCP 子进程已退出（code=' + String(code) + '，signal=' + String(signal) + '），本次调用无法完成。' +
          (stderrLines.length === 0 ? '' : '子进程 stderr 末行：' + stderrLines[stderrLines.length - 1]),
        { code, signal }
      )
    )
  })
  child0.on('error', (cause) => {
    record('spawn-error', describeCause(cause))
    failPending(new McpTransportError('MCP 子进程启动或运行失败：' + describeCause(cause)))
  })

  const request = (method, params) => {
    requestId += 1
    const id = requestId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(
          new McpTransportError(
            'MCP 请求超时（' + String(descriptor.timeoutMs) + ' ms，方法 ' + method + '）：' +
              '服务端没有在期限内响应，可能是它卡住了，也可能它根本没实现这个方法。'
          )
        )
      }, descriptor.timeoutMs)
      pending.set(id, { resolve, reject, timer, method })
      try {
        const frame = { jsonrpc: JSONRPC_VERSION, id, method }
        if (params !== undefined) frame.params = params
        writeFrame(frame)
        record('request', { id, method, params: params === undefined ? null : params })
      } catch (cause) {
        clearTimeout(timer)
        pending.delete(id)
        reject(cause instanceof Error ? cause : new McpTransportError(String(cause)))
      }
    })
  }

  const notify = (method, params) => {
    const frame = { jsonrpc: JSONRPC_VERSION, method }
    if (params !== undefined) frame.params = params
    writeFrame(frame)
    record('notification-out', method)
  }

  const connection = {
    transport: 'stdio',
    key: descriptor.key,
    /** 子进程是否已不可用（已退出或已显式关闭）。 */
    get alive() {
      if (closed === true) return false
      return child0.exitCode === null && exitInfo.code === null
    },
    get pid() {
      return child0.pid === undefined ? null : child0.pid
    },
    get initResult() {
      return initResult
    },
    async initialize() {
      if (initResult !== null) return initResult
      const result = await request('initialize', {
        protocolVersion: descriptor.protocolVersion,
        capabilities: CLIENT_CAPABILITIES,
        clientInfo: CLIENT_INFO
      })
      initResult = result === null || typeof result !== 'object' ? {} : result
      // 握手确认是通知，不回帧；某些服务端在收到它之前不接受 tools/list。
      try {
        notify('notifications/initialized', {})
      } catch {
        // 通知发不出去不影响握手结果本身；真正的问题会在下一次请求上暴露。
      }
      return initResult
    },
    async listTools() {
      if (toolsCache !== null) return toolsCache
      await connection.initialize()
      const result = await request('tools/list', {})
      const tools = Array.isArray(result.tools) ? result.tools : []
      toolsCache = tools
      return tools
    },
    async callTool(name, args) {
      await connection.initialize()
      return request('tools/call', { name, arguments: args })
    },
    async close() {
      if (closed === true) return
      // 按 MCP 惯例先礼后兵：发 shutdown 请求（协议未强制，服务端不实现时回
      // Method not found，忽略即可），再关 stdin 让进程正常退出，超时才 kill。
      // 注意先发帧再把 closed 置真：writeFrame 会拒绝已关闭的连接，顺序反了
      // 就永远发不出这一帧，graceful shutdown 会静默退化成 Kill。
      let shutdownSettled = null
      try {
        const shutdownRequest = request('shutdown', {})
        // 服务端退出而不回帧时这个 Promise 会晚些被 reject；挂一个空的 catch，
        // 否则它会变成未处理的拒绝，让整个宿主进程以一个「无关错误」退出。
        shutdownRequest.catch(() => {})
        shutdownSettled = Promise.race([
          shutdownRequest,
          new Promise((resolve) => setTimeout(resolve, 500))
        ]).catch(() => {})
      } catch {
        // 服务端不支持 shutdown 属于正常情况，不是错误。
      }
      closed = true
      if (shutdownSettled !== null) await shutdownSettled
      try {
        if (child0.stdin !== null) child0.stdin.end()
      } catch {
        // stdin 已关闭：继续走等待退出。
      }
      const exited = await new Promise((resolve) => {
        if (child0.exitCode !== null || exitInfo.code !== null) {
          resolve(true)
          return
        }
        const timer = setTimeout(() => resolve(false), descriptor.shutdownTimeoutMs === undefined
          ? DEFAULT_SHUTDOWN_TIMEOUT_MS
          : descriptor.shutdownTimeoutMs)
        child0.once('exit', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
      if (exited === false) {
        record('kill', { pid: child0.pid === undefined ? null : child0.pid })
        try {
          child0.kill('SIGTERM')
        } catch {
          // 进程可能已经自己退了，这不是错误。
        }
      }
      failPending(new McpTransportError('MCP 连接已关闭，未完成的请求作废。'))
      void stderrLines
    }
  }

  return connection
}

/**
 * 建立一条 MCP over HTTP 连接。
 *
 * 用全局 fetch（Node 18 起内置），因此仍然零依赖。流式响应按 SSE 处理：
 * 每行以 data: 开头，取 id 匹配的那一帧。
 */
function openHttpConnection(descriptor, logger, diagnostics) {
  let requestId = 0
  let closed = false
  let toolsCache = null
  let initResult = null

  const record = (kind, detail) => {
    diagnostics.events.push({ kind, detail, at: Date.now() })
  }

  const send = async (message) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), descriptor.timeoutMs)
    try {
      const response = await fetch(descriptor.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...descriptor.headers
        },
        body: JSON.stringify(message),
        signal: controller.signal
      })
      if (response.status === 202 || response.status === 204) return null
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new McpTransportError(
          'MCP over HTTP 返回 ' + String(response.status) + '：' + text.slice(0, 300),
          { status: response.status }
        )
      }
      const contentType = response.headers.get('content-type') === null ? '' : String(response.headers.get('content-type'))
      if (contentType.includes('text/event-stream')) {
        const text = await response.text()
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          try {
            const frame = JSON.parse(payload)
            if (message.id !== undefined && message.id !== null && frame.id !== message.id) continue
            return frame
          } catch {
            diagnostics.badLines.push(payload)
          }
        }
        throw new McpTransportError('MCP over HTTP 的 SSE 响应里没有找到与请求 id 对应的帧。')
      }
      const text = await response.text()
      try {
        return JSON.parse(text)
      } catch (cause) {
        throw new McpTransportError('MCP over HTTP 响应不是 JSON：' + text.slice(0, 300))
      }
    } catch (cause) {
      if (cause instanceof McpChannelError) throw cause
      if (cause instanceof Error && cause.name === 'AbortError') {
        throw new McpTransportError(
          'MCP over HTTP 请求超时（' + String(descriptor.timeoutMs) + ' ms）：' + descriptor.url
        )
      }
      throw new McpTransportError('MCP over HTTP 请求失败：' + describeCause(cause))
    } finally {
      clearTimeout(timer)
    }
  }

  const request = async (method, params) => {
    requestId += 1
    const id = requestId
    const frame = { jsonrpc: JSONRPC_VERSION, id, method }
    if (params !== undefined) frame.params = params
    record('http-request', { id, method })
    const response = await send(frame)
    if (response === null) return {}
    if (response.error !== undefined && response.error !== null) {
      throw new McpTransportError(
        'MCP over HTTP 返回协议错误 [' + String(response.error.code) + ']：' + String(response.error.message) +
          '（本次调用方法 ' + method + '）'
      )
    }
    return response.result === undefined ? {} : response.result
  }

  const notify = async (method, params) => {
    const frame = { jsonrpc: JSONRPC_VERSION, method }
    if (params !== undefined) frame.params = params
    await send(frame).catch((cause) => {
      if (logger !== null) logger.warn('MCP over HTTP 发送通知 ' + method + ' 失败（忽略）：' + describeCause(cause))
    })
  }

  const connection = {
    transport: 'http',
    key: descriptor.key,
    get alive() {
      return closed === false
    },
    get pid() {
      return null
    },
    get initResult() {
      return initResult
    },
    async initialize() {
      if (initResult !== null) return initResult
      const result = await request('initialize', {
        protocolVersion: descriptor.protocolVersion,
        capabilities: CLIENT_CAPABILITIES,
        clientInfo: CLIENT_INFO
      })
      initResult = result === null || typeof result !== 'object' ? {} : result
      await notify('notifications/initialized', {})
      return initResult
    },
    async listTools() {
      if (toolsCache !== null) return toolsCache
      await connection.initialize()
      const result = await request('tools/list', {})
      const tools = Array.isArray(result.tools) ? result.tools : []
      toolsCache = tools
      return tools
    },
    async callTool(name, args) {
      await connection.initialize()
      return request('tools/call', { name, arguments: args })
    },
    async close() {
      if (closed === true) return
      closed = true
      await request('shutdown', {}).catch(() => {})
      toolsCache = null
      initResult = null
    }
  }

  return connection
}

/**
 * 模块级连接注册表：按服务端描述复用连接，带引用计数。
 *
 * 放在模块级而不是每个通道实例里，是因为 Profile 常把同一个 MCP 服务端同时
 * 挂给多个 Provider（当前三个工具全部指向同一个 mcp-server）。按实例缓存会起
 * 三个子进程，既浪费又会让 Provider 侧的会话状态分裂。
 */
const REGISTRY = new Map()

/**
 * 创建 MCP 通道。
 *
 * 参数:
 *   options.channelConfig: Profile 下发的接入描述（必填）。
 *   options.logger: 日志门面，缺省静默。
 *   options.rootOverride: 显式指定 root_hint 解析结果（测试用）。
 *   options.env: 追加给子进程的环境变量（provider-client 用它传 CEP 地址）。
 *   options.timeoutMs: 单次协议请求上限。
 *   options.defaultArguments: 工具入参的缺省值（channel_config 之外的第二来源）。
 *
 * 返回:
 *   { invoke(toolName, args), listTools(), close(), describe(), handshake }。
 *
 * invoke 的返回是运行时的统一内部结构：
 *   { fragments, filteredOut, warnings, latencyMs }，另附 handshake 与 diagnostics
 *   两个诊断字段（多出来的字段对上层是透明的，不影响旧调用方）。
 */
export function create(options) {
  const settings = options === null || options === undefined ? {} : options
  const logger = settings.logger === undefined || settings.logger === null ? null : settings.logger
  const defaults =
    settings.defaultArguments !== null && typeof settings.defaultArguments === 'object'
      ? settings.defaultArguments
      : {}

  const descriptor = normalizeServerConfig(settings.channelConfig, {
    rootOverride: settings.rootOverride,
    env: settings.env,
    timeoutMs: settings.timeoutMs
  })
  descriptor.shutdownTimeoutMs = Number.isFinite(settings.shutdownTimeoutMs)
    ? settings.shutdownTimeoutMs
    : DEFAULT_SHUTDOWN_TIMEOUT_MS

  const diagnostics = {
    transport: descriptor.transport,
    key: descriptor.key,
    command: descriptor.commandText === undefined ? null : descriptor.commandText,
    args: Array.isArray(descriptor.args) ? descriptor.args.slice() : [],
    cwd: descriptor.cwd === undefined ? null : descriptor.cwd,
    url: descriptor.url === undefined ? null : descriptor.url,
    events: [],
    stderr: [],
    badLines: [],
    unmatchedResponses: [],
    spawns: 0
  }

  /**
   * 本通道实例持有的那一份引用。
   *
   * 【为什么是「每实例恰好一份」而不是「每次调用加一」】
   * 引用计数要回答的只有一件事：还有没有人在用这条连接。按调用次数加一，计数器
   * 就变成了「历史调用次数」——close 只减一次，永远减不到零，连接在插件卸载后
   * 还活着。因此本实例第一次用到连接时领一份，之后所有调用复用同一份，close 时
   * 归还那一份。不同 Provider 各领一份，同一服务端仍只有一个子进程。
   */
  let held = null

  /** 归还一份引用；归零就真正关闭并把该描述从注册表摘掉。 */
  const releaseEntry = (entry) => {
    entry.refs -= 1
    if (entry.refs > 0) return
    if (REGISTRY.get(descriptor.key) === entry) REGISTRY.delete(descriptor.key)
    // 关闭是异步的；调用方（close）会 await 自己的那一次，这里不阻塞归还流程。
    void Promise.resolve(entry.connection.close()).catch(() => {})
  }

  /** 取（或新建）本描述对应的共享连接，并保证本实例持有一份引用。 */
  const acquire = () => {
    // 已持有且连接还活着：直接复用，绝不重复加引用。
    if (held !== null && held.connection.alive === true) return held

    if (held !== null) {
      // 持有的连接已失效（子进程退出）：先归还旧引用，再重新领。
      releaseEntry(held)
      held = null
    }

    let entry = REGISTRY.get(descriptor.key)
    if (entry !== undefined && entry.connection.alive !== true) {
      // 崩溃恢复：已退出的连接不能复用，就地重建。
      REGISTRY.delete(descriptor.key)
      if (logger !== null) {
        logger.warn('MCP 连接已失效（子进程已退出），按需重新拉起：' + describeKey(descriptor))
      }
      entry = undefined
    }

    if (entry === undefined) {
      const connection =
        descriptor.transport === 'http'
          ? openHttpConnection(descriptor, logger, diagnostics)
          : openStdioConnection(descriptor, logger, diagnostics)
      diagnostics.spawns += 1
      entry = { connection, refs: 0, descriptor }
      REGISTRY.set(descriptor.key, entry)
    }

    entry.refs += 1
    held = entry
    return entry
  }

  let released = false

  const invoke = async (toolName, args) => {
    const name = typeof toolName === 'string' ? toolName.trim() : ''
    if (name === '') {
      throw new McpToolError('MCP 通道调用需要非空的工具名。')
    }

    const entry = acquire()
    const connection = entry.connection

    let tools
    try {
      tools = await connection.listTools()
    } catch (cause) {
      throw asChannelError(cause, 'MCP 通道列举工具失败（工具 ' + name + '）：')
    }

    const tool = tools.find((item) => item !== null && typeof item === 'object' && item.name === name)
    if (tool === undefined) {
      const available = tools
        .filter((item) => item !== null && typeof item === 'object')
        .map((item) => String(item.name))
        .join('、')
      throw new McpToolError(
        'MCP 服务端没有名为 ' + JSON.stringify(name) + ' 的工具。' +
          '该服务端提供的工具是：' + (available === '' ? '（空列表）' : available) + '。' +
          'Profile.tools[].name 必须与服务端 tools/list 里的名字一致，否则模型会去调一个不存在的工具。',
        { toolName: name, available }
      )
    }

    const selected = selectArguments(tool.inputSchema, args, defaults)
    if (selected.missing.length > 0) {
      throw new McpToolError(
        'MCP 工具 ' + name + ' 缺少必填参数：' + selected.missing.join('、') + '。' +
          '这些参数来自 Profile.tools[].constraints，或 channel_config.default_arguments；' +
          '运行时不会替模型猜一个值，因为猜错的口径会直接进结论。',
        { toolName: name, missing: selected.missing }
      )
    }

    const startedAt = highResNow()
    let result
    try {
      result = await connection.callTool(name, selected.args)
    } catch (cause) {
      throw asChannelError(cause, 'MCP 工具 ' + name + ' 调用失败：')
    }
    const latencyMs = highResNow() - startedAt

    if (result !== null && typeof result === 'object' && result.isError === true) {
      // isError 是 tools/call 的「业务失败」：工具跑了但没拿到证据。它不是协议错误，
      // 但也不能当空结果吞掉——那会让模型以为「本来就没有这条口径」。
      throw new McpToolError(
        'MCP 工具 ' + name + ' 返回业务错误：' + firstTextContent(result),
        { toolName: name }
      )
    }

    const internal = toInternalResult(result, latencyMs)
    return {
      ...internal,
      handshake: {
        protocolVersion: connection.initResult === null ? descriptor.protocolVersion : connection.initResult.protocolVersion,
        serverInfo: connection.initResult === null ? null : connection.initResult.serverInfo
      },
      diagnostics: {
        transport: descriptor.transport,
        command: diagnostics.command,
        args: diagnostics.args,
        cwd: diagnostics.cwd,
        url: diagnostics.url,
        pid: connection.pid,
        spawns: diagnostics.spawns,
        droppedArguments: selected.dropped,
        badLines: diagnostics.badLines.slice(),
        stderrTail: diagnostics.stderr.slice(-5),
        // 最近若干条协议事件（发了哪些帧、回了哪些帧）：联调与排障时，
        // 「一帧都没发出去」和「发了但没回」是完全不同的两件事。
        events: diagnostics.events.slice(-24)
      }
    }
  }

  /** 不取数，只确认连接可用并拿到工具清单（诊断与联调用）。 */
  const listTools = async () => {
    const entry = acquire()
    const tools = await entry.connection.listTools()
    return { tools, handshake: entry.connection.initResult, diagnostics }
  }

  const close = async () => {
    if (released === true) return
    released = true
    if (held === null) return
    const entry = held
    held = null
    entry.refs -= 1
    if (entry.refs > 0) return
    if (REGISTRY.get(descriptor.key) === entry) REGISTRY.delete(descriptor.key)
    // 这一份是最后一个引用：真正发 shutdown、等退出、超时才 kill。
    await entry.connection.close()
  }

  return {
    invoke,
    listTools,
    close,
    /** 通道自述：便于日志与联调核对「接的是哪个服务端」。 */
    describe: () => ({
      transport: descriptor.transport,
      command: descriptor.commandText === undefined ? null : descriptor.commandText,
      args: diagnostics.args,
      cwd: diagnostics.cwd,
      url: descriptor.url === undefined ? null : descriptor.url
    }),
    get diagnostics() {
      return diagnostics
    }
  }
}

/**
 * 关闭全部已登记的连接。
 *
 * 插件卸载时必须调它：一个没被关掉的子进程会一直活着啃 CPU、占端口，
 * 而宿主看到的是「插件已经卸载了」，排查方向会完全错。
 */
export async function shutdownAll() {
  const entries = [...REGISTRY.values()]
  REGISTRY.clear()
  for (const entry of entries) {
    try {
      await entry.connection.close()
    } catch {
      // 关闭失败不该阻止其他连接释放。
    }
  }
}

/** 供测试与诊断使用：当前登记了几条连接。 */
export function activeConnectionCount() {
  return REGISTRY.size
}

/** 渲染服务端描述用于日志。 */
function describeKey(descriptor) {
  if (descriptor.transport === 'http') return descriptor.url
  return descriptor.commandText + ' ' + (Array.isArray(descriptor.args) ? descriptor.args.join(' ') : '')
}

/** 取 CallToolResult 里的第一段文本，用于错误信息。 */
function firstTextContent(result) {
  const content = result !== null && typeof result === 'object' && Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && typeof block.text === 'string' && block.text.trim() !== '') {
      return block.text.trim()
    }
  }
  return '（服务端未给出错误正文）'
}

/** 把任意异常包成带前缀的通道错误，保留原始类型信息。 */
function asChannelError(cause, prefix) {
  if (cause instanceof McpChannelError) {
    return new cause.constructor(prefix + cause.message, cause.details)
  }
  return new McpTransportError(prefix + describeCause(cause))
}

/** 高精度毫秒时钟。 */
function highResNow() {
  const hrtime = typeof process === 'undefined' ? undefined : process.hrtime
  if (hrtime !== undefined && hrtime !== null && typeof hrtime.bigint === 'function') {
    return Number(hrtime.bigint()) / 1e6
  }
  return Date.now()
}
