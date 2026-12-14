/**
 * MCP 通道（channels/mcp）：把 Profile 下发的接入方式真正跑起来。
 *
 * 【这个执行器在 SDK 里扮演什么角色】
 * SDK 不是「只产配置」的编译器。Profile 下发的是接入方式本身（channel=mcp 加
 * channel_config：启动什么命令、走什么传输），必须有人在自己的进程里把 MCP 服务端
 * 拉起来、按协议调它的工具。这件事与宿主无关，因此属于 SDK；宿主适配器只需要
 * 把 plan.mcpServers 的条目交给本模块。
 *
 * 【为什么自己实现最小 MCP 客户端，不引依赖】
 * 零运行时依赖是硬约束：SDK 要能被任意宿主以「一个目录」挂起来，多一个依赖就多一份
 * 装不上的风险，而装不上时的失败形态是整个场景起不来。MCP 的 stdio 传输恰好足够简单：
 * 一行一个 JSON-RPC 帧（NDJSON），换行即帧边界。本模块只实现客户端真正会用到的方法：
 * initialize、notifications/initialized、tools/list、tools/call、ping，关闭时发 shutdown。
 *
 * 【stdout 是协议流，不是日志流】
 * 子进程的 stdout 每一行都必须是一个完整 JSON-RPC 对象。现实里第三方 MCP 服务端常把
 * 调试日志写到 stdout（该协议最常见的故障）：如果解析失败就把整条连接判死，一次无关
 * 紧要的日志就会让一个本来可用的 Provider 永久不可用。因此处置是：非 JSON 行记入诊断
 * 并告警，连接继续可用。
 *
 * 【连接复用与崩溃恢复】
 * 同一个 MCP 服务端通常被多个工具共用。每次调用都 spawn 一个新进程既慢又会把 Provider
 * 侧的会话状态打散，因此按「服务端描述」在模块级注册表里复用连接：同样的描述只起一个
 * 进程。注册表带引用计数，谁 close 只减自己那一条，归零才真正关闭进程。
 * 崩溃恢复的口径是「自愈而不是永久失效」：每次 invoke 前检查子进程是否已退出，
 * 已退出就重新拉起、重新 initialize、重新 tools/list。
 *
 * 【DECISIONS D3：环境变量只下发最小集】
 * env 由 channel_config.env 的字符串值加 options.providerEnv 合并，providerEnv 覆盖
 * 同名项、空串丢弃。绝不继承宿主 process.env：把宿主的 ANTHROPIC_API_KEY、云厂商凭据
 * 交给一个第三方 MCP 服务端进程是凭据泄露，不是设计差异。PATH 与 HOME 是否补，
 * 由适配器通过 providerEnv 显式决定——它知道宿主环境，SDK 不替它猜。
 *
 * 【DECISIONS D4：只锚定像路径的参数】
 * --port 不能被拼成 /repo/--port，8010 不能被拼成 /repo/8010。判定只看形态，
 * 逻辑在 paths.js 里，与接入计划共用同一套口径。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { dirname } from 'node:path'

import {
  McpChannelError,
  McpConfigError,
  McpToolError,
  McpTransportError,
  isPlainObject
} from '../errors.js'
import { filterArguments } from '../arguments.js'
import { anchorPath } from '../paths.js'

/** 默认协商版本：2024-11-05 是当前生态里接受度最广的一版。 */
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

/** 客户端身份，出现在 initialize 请求的 clientInfo 里。 */
export const CLIENT_INFO = Object.freeze({
  name: 'cep-sdk-mcp-client',
  version: '0.1.0'
})

/** 本客户端声明具备的能力：不声明资源、提示词、采样，避免服务端发来我们答不了的反向请求。 */
const CLIENT_CAPABILITIES = Object.freeze({ roots: { listChanged: false }, sampling: {} })

/** JSON-RPC 版本号。 */
const JSONRPC_VERSION = '2.0'

/** 关闭时等待子进程退出的默认上限；超时即 kill。 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000

/** 单次协议请求（含 initialize）的默认上限。 */
const DEFAULT_CALL_TIMEOUT_MS = 15000

/** 裸名 node 的候选写法。 */
const NODE_COMMAND_NAMES = Object.freeze(['node', 'nodejs'])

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
 * SDK 没有内置根目录映射：仓库根、运行时根属于宿主事实，由适配器通过
 * options.pathRoots 传入。声明了 root_hint 却没有对应根时抛错，不猜一个。
 * @param {unknown} rootHint 配置里的 root_hint。
 * @param {object} settings 执行器选项。
 * @returns {string|null} 绝对目录，或 null（没有声明 root_hint）。
 * @throws {McpConfigError} 声明了 root_hint 但没有对应根时抛出。
 */
export function resolveRoot(rootHint, settings) {
  if (isNonEmptyString(settings.rootOverride)) return settings.rootOverride.trim()
  const key = typeof rootHint === 'string' ? rootHint.trim() : ''
  if (key === '') {
    return isNonEmptyString(settings.defaultRoot) ? settings.defaultRoot.trim() : null
  }
  const pathRoots = isPlainObject(settings.pathRoots) ? settings.pathRoots : null
  if (pathRoots !== null && isNonEmptyString(pathRoots[key])) return pathRoots[key].trim()
  throw new McpConfigError(
    'MCP 通道不认识 root_hint ' + JSON.stringify(key) + '：' +
      '执行器没有内置的根目录映射，请由适配器通过 options.pathRoots 传入 ' +
      (pathRoots === null ? '（当前未提供任何根目录）' : '（当前可用口令：' + Object.keys(pathRoots).join('、') + '）') +
      '。root_hint 用来把 channel_config 里的相对路径锚定到某个根，认不出来就无法确定要启动哪个程序。'
  )
}

/**
 * 合并子进程环境变量：只取字符串值，providerEnv 覆盖同名声明值，空串丢弃。
 * @param {unknown} declaredEnv channel_config.env。
 * @param {unknown} providerEnv options.providerEnv。
 * @returns {object} 最终环境变量表。
 */
export function mergeEnv(declaredEnv, providerEnv) {
  const merged = {}
  for (const layer of [declaredEnv, providerEnv]) {
    if (isPlainObject(layer) === false) continue
    for (const key of Object.keys(layer)) {
      const value = layer[key]
      if (typeof value !== 'string' || value === '') continue
      merged[key] = value
    }
  }
  return merged
}

/**
 * 把 channel_config 归一化成一份可缓存的「服务端描述」。
 *
 * 归一化的意义是让连接复用有稳定的键：同一份描述只对应一个子进程。
 * @param {unknown} channelConfig Profile 下发的接入描述。
 * @param {object} options {pathRoots, rootOverride, defaultRoot, nodeExecutable,
 *   providerEnv, timeoutMs, shutdownTimeoutMs, cwd, useProcessExecPath}。
 * @returns {object} 归一化描述。
 * @throws {McpConfigError} 形态不合法时抛出。
 */
export function normalizeServerConfig(channelConfig, options) {
  const settings = isPlainObject(options) ? options : {}
  if (isPlainObject(channelConfig) === false) {
    throw new McpConfigError(
      'MCP 通道的 channel_config 必须是对象，收到 ' + (channelConfig === null ? 'null' : typeof channelConfig) + '。'
    )
  }

  const transport = isNonEmptyString(channelConfig.transport) ? channelConfig.transport.trim() : 'stdio'
  if (transport !== 'stdio' && transport !== 'http') {
    throw new McpConfigError(
      'MCP 通道只支持 stdio 与 http 两种传输，Profile 声明的是 ' + JSON.stringify(transport) +
        '。传输方式认不出来就无法确定怎么与 Provider 建立连接。'
    )
  }

  const env = mergeEnv(channelConfig.env, settings.providerEnv)
  const protocolVersion = isNonEmptyString(channelConfig.protocol_version)
    ? channelConfig.protocol_version.trim()
    : DEFAULT_PROTOCOL_VERSION
  const timeoutMs = Number.isFinite(settings.timeoutMs)
    ? settings.timeoutMs
    : Number.isFinite(channelConfig.timeout_ms)
      ? channelConfig.timeout_ms
      : DEFAULT_CALL_TIMEOUT_MS
  const shutdownTimeoutMs = Number.isFinite(settings.shutdownTimeoutMs)
    ? settings.shutdownTimeoutMs
    : DEFAULT_SHUTDOWN_TIMEOUT_MS

  if (transport === 'http') {
    const url = typeof channelConfig.url === 'string' ? channelConfig.url.trim() : ''
    if (url === '') {
      throw new McpConfigError('MCP 通道的 http 传输需要 channel_config.url（MCP 端点地址），当前为空。')
    }
    const headers = isPlainObject(channelConfig.headers) ? channelConfig.headers : {}
    return { transport: 'http', url, headers, protocolVersion, timeoutMs, shutdownTimeoutMs, env, key: 'http|' + url }
  }

  const commandText = typeof channelConfig.command === 'string' ? channelConfig.command.trim() : ''
  if (commandText === '') {
    throw new McpConfigError('MCP 通道的 stdio 传输需要 channel_config.command（要启动的程序），当前为空。')
  }

  const root = resolveRoot(channelConfig.root_hint, settings)
  const rawArgs = Array.isArray(channelConfig.args) ? channelConfig.args : []
  const args = rawArgs
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => anchorPath(item, root))

  const declaredCwd = isNonEmptyString(channelConfig.cwd) ? channelConfig.cwd.trim() : ''
  const cwd = declaredCwd !== ''
    ? anchorPath(declaredCwd, root)
    : isNonEmptyString(settings.cwd)
      ? settings.cwd.trim()
      : root

  const nodeExecutable = isNonEmptyString(settings.nodeExecutable) ? settings.nodeExecutable.trim() : ''
  let command = commandText
  if (NODE_COMMAND_NAMES.includes(commandText)) {
    if (nodeExecutable !== '') {
      command = nodeExecutable
    } else if (settings.useProcessExecPath !== false) {
      // 执行器允许这一处环境依赖：运行本代码的进程自身一定是一个 Node，
      // 而子进程的 PATH 里不一定有 node。接入计划（纯函数）不这么做。
      command = process.execPath
    }
  } else if (root !== null) {
    command = anchorPath(command, root)
  }

  return {
    transport: 'stdio',
    command,
    commandText,
    args,
    cwd,
    env,
    protocolVersion,
    timeoutMs,
    shutdownTimeoutMs,
    key: ['stdio', command, args.join('\u0000'), cwd === null ? '' : cwd].join('|')
  }
}

/**
 * 解析一段 MCP tools/call 返回的文本，还原成结构化片段。
 *
 * MCP 的 CallToolResult 只保证 content 里是若干文本块，结构化的证据清单落在文本里。
 * 解析顺序：先看结构化内容（协议里可选），再按证据块解析；一块都认不出来时，
 * 把整段文本作为一条无来源的片段保留——宁可少解析，也不能把 Provider 真的返回过的
 * 内容丢掉。
 * @param {unknown} text 工具返回的文本。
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
      current.content = current.content === ''
        ? line.replace(/^\s{1,4}/, '')
        : current.content + '\n' + line.replace(/^\s{1,4}/, '')
    }
  }

  for (const fragment of fragments) fragment.content = fragment.content.trim()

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
 * 把一份 MCP CallToolResult 转成 SDK 的内部片段结构。
 * @param {unknown} result JSON-RPC 的 result。
 * @param {number} latencyMs 本次调用实测耗时。
 * @returns {{fragments: object[], filteredOut: number, warnings: string[], latencyMs: number}} 内部结构。
 */
export function toInternalResult(result, latencyMs) {
  const safe = isPlainObject(result) ? result : {}
  const measured = Number.isFinite(latencyMs) ? latencyMs : 0

  const structured = safe.structuredContent
  if (isPlainObject(structured) && Array.isArray(structured.fragments)) {
    return {
      fragments: structured.fragments,
      filteredOut: typeof structured.filteredOut === 'number' ? structured.filteredOut : 0,
      warnings: Array.isArray(structured.warnings) ? structured.warnings : [],
      latencyMs: measured
    }
  }

  const content = Array.isArray(safe.content) ? safe.content : []
  const merged = { fragments: [], filteredOut: 0, warnings: [] }
  for (const block of content) {
    if (isPlainObject(block) === false) continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const parsed = parseEvidenceText(block.text)
    merged.fragments.push(...parsed.fragments)
    merged.filteredOut += parsed.filteredOut
    merged.warnings.push(...parsed.warnings)
  }
  return { ...merged, latencyMs: measured }
}

/**
 * 建立一条 stdio 连接（内部使用）。
 * @param {object} descriptor 归一化描述。
 * @param {unknown} logger 日志门面。
 * @param {object} diagnostics 诊断容器。
 * @returns {object} 连接对象。
 */
function openStdioConnection(descriptor, logger, diagnostics) {
  const pending = new Map()
  let requestId = 0
  let closed = false
  let toolsCache = null
  let initResult = null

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

  const spawnOptions = { stdio: ['pipe', 'pipe', 'pipe'], env: descriptor.env }
  if (isNonEmptyString(descriptor.cwd)) spawnOptions.cwd = descriptor.cwd
  const child = spawn(descriptor.command, descriptor.args, spawnOptions)

  record('spawn', {
    command: descriptor.command,
    args: descriptor.args.slice(),
    cwd: descriptor.cwd === null ? null : descriptor.cwd,
    pid: child.pid === undefined ? null : child.pid
  })

  const stderrLines = []
  if (child.stderr !== null) {
    const stderrReader = createInterface({ input: child.stderr })
    stderrReader.on('line', (line) => {
      stderrLines.push(line)
      if (stderrLines.length > 200) stderrLines.shift()
      diagnostics.stderr.push(line)
      if (isPlainObject(logger) && typeof logger.info === 'function') {
        logger.info('MCP 子进程 stderr：' + line)
      }
    })
  }

  const writeFrame = (message) => {
    if (closed === true || child.stdin === null) {
      throw new McpTransportError(
        'MCP 子进程 stdin 已关闭，无法发送 ' + String(message.method === undefined ? 'response' : message.method) + '。'
      )
    }
    try {
      child.stdin.write(JSON.stringify(message) + '\n')
    } catch (cause) {
      throw new McpTransportError('写 MCP 帧失败：' + describeCause(cause))
    }
  }

  const handleServerRequest = (message) => {
    record('server-request', message.method)
    let result = null
    let error = null
    if (message.method === 'ping') {
      result = {}
    } else if (message.method === 'roots/list') {
      result = { roots: [] }
    } else {
      // 明确回 Method not found 而不是不理：不理会让服务端一直等这个 id，
      // 它的内部状态就卡住了，表现出来是「后面所有调用都超时」。
      error = { code: -32601, message: '客户端不支持反向请求：' + String(message.method) }
    }
    writeFrame(error === null
      ? { jsonrpc: JSONRPC_VERSION, id: message.id, result }
      : { jsonrpc: JSONRPC_VERSION, id: message.id, error })
  }

  const settle = (message) => {
    const id = message.id
    const entry = pending.get(id)
    if (entry === undefined) {
      diagnostics.unmatchedResponses.push(message)
      return
    }
    clearTimeout(entry.timer)
    pending.delete(id)
    if (message.error !== undefined && message.error !== null) {
      const error = message.error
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
    record('response', {
      id,
      method: entry.method,
      keys: isPlainObject(result) ? Object.keys(result) : [],
      isError: isPlainObject(result) && result.isError === true
    })
    entry.resolve(result)
  }

  const stdoutReader = createInterface({ input: child.stdout })
  stdoutReader.on('line', (line) => {
    if (line.trim() === '') return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      diagnostics.badLines.push(line)
      record('bad-line', line.slice(0, 200))
      if (isPlainObject(logger) && typeof logger.warn === 'function') {
        logger.warn(
          'MCP 通道在 stdout 读到非协议行，已记入诊断并继续（服务端应把日志写到 stderr）：' + line.slice(0, 200)
        )
      }
      return
    }
    if (isPlainObject(message) === false) {
      diagnostics.badLines.push(line)
      return
    }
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

  const exitInfo = { code: null, signal: null }
  child.on('exit', (code, signal) => {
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
  child.on('error', (cause) => {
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
        record('request', { id, method })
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
    get alive() {
      if (closed === true) return false
      return child.exitCode === null && exitInfo.code === null
    },
    get pid() {
      return child.pid === undefined ? null : child.pid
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
      initResult = isPlainObject(result) ? result : {}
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
      // 先礼后兵：发 shutdown 请求（协议未强制，服务端不实现时忽略），再关 stdin，
      // 超时才 kill。注意先发帧再把 closed 置真，否则这一帧永远发不出去。
      let shutdownSettled = null
      try {
        const shutdownRequest = request('shutdown', {})
        shutdownRequest.catch(() => {})
        shutdownSettled = Promise.race([
          shutdownRequest,
          new Promise((resolve) => setTimeout(resolve, 500))
        ]).catch(() => {})
      } catch {
        // 服务端不支持 shutdown 属于正常情况。
      }
      closed = true
      if (shutdownSettled !== null) await shutdownSettled
      try {
        if (child.stdin !== null) child.stdin.end()
      } catch {
        // stdin 已关闭：继续走等待退出。
      }
      const exited = await new Promise((resolve) => {
        if (child.exitCode !== null || exitInfo.code !== null) {
          resolve(true)
          return
        }
        const timer = setTimeout(() => resolve(false), descriptor.shutdownTimeoutMs)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
      if (exited === false) {
        record('kill', { pid: child.pid === undefined ? null : child.pid })
        try {
          child.kill('SIGTERM')
        } catch {
          // 进程可能已经自己退了，这不是错误。
        }
      }
      failPending(new McpTransportError('MCP 连接已关闭，未完成的请求作废。'))
    }
  }

  return connection
}

/**
 * 建立一条 MCP over HTTP 连接。
 *
 * 用全局 fetch（Node 18 起内置），因此仍然零依赖。流式响应按 SSE 处理：
 * 每行以 data: 开头，取 id 匹配的那一帧。
 * @param {object} descriptor 归一化描述。
 * @param {unknown} logger 日志门面。
 * @param {object} diagnostics 诊断容器。
 * @returns {object} 连接对象。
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
      if (response.ok !== true) {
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
          if (trimmed.startsWith('data:') === false) continue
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
      } catch {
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
      if (isPlainObject(logger) && typeof logger.warn === 'function') {
        logger.warn('MCP over HTTP 发送通知 ' + method + ' 失败（忽略）：' + describeCause(cause))
      }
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
      initResult = isPlainObject(result) ? result : {}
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
 * 放在模块级而不是每个通道实例里，是因为同一份 Profile 常把同一个 MCP 服务端
 * 同时挂给多个工具。按实例缓存会起多个子进程，既浪费又会让 Provider 侧的会话状态分裂。
 */
const REGISTRY = new Map()

/**
 * 创建 MCP 通道。
 *
 * 两种入参形态：
 *   1. options.server：plan.mcpServers 里的条目（已锚定、env 已合并），直接使用；
 *   2. options.channelConfig：原始 channel_config，配合 pathRoots 等环境事实归一化。
 *
 * @param {object} options 见上。
 * @returns {object} {invoke, listTools, close, describe, diagnostics, handshake}。
 */
export function createMcpChannel(options) {
  const settings = isPlainObject(options) ? options : {}
  const logger = settings.logger === undefined ? null : settings.logger

  const descriptor = isPlainObject(settings.server) === true
    ? descriptorFromServer(settings.server, settings)
    : normalizeServerConfig(settings.channelConfig, settings)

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

  let held = null
  let released = false

  const releaseEntry = (entry) => {
    entry.refs -= 1
    if (entry.refs > 0) return
    if (REGISTRY.get(descriptor.key) === entry) REGISTRY.delete(descriptor.key)
    void Promise.resolve(entry.connection.close()).catch(() => {})
  }

  const acquire = () => {
    if (held !== null && held.connection.alive === true) return held
    if (held !== null) {
      releaseEntry(held)
      held = null
    }
    let entry = REGISTRY.get(descriptor.key)
    if (entry !== undefined && entry.connection.alive !== true) {
      REGISTRY.delete(descriptor.key)
      if (isPlainObject(logger) && typeof logger.warn === 'function') {
        logger.warn('MCP 连接已失效（子进程已退出），按需重新拉起：' + describeKey(descriptor))
      }
      entry = undefined
    }
    if (entry === undefined) {
      const connection = descriptor.transport === 'http'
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

  const invoke = async (toolName, args) => {
    const name = typeof toolName === 'string' ? toolName.trim() : ''
    if (name === '') throw new McpToolError('MCP 通道调用需要非空的工具名。')

    const entry = acquire()
    const connection = entry.connection

    let tools
    try {
      tools = await connection.listTools()
    } catch (cause) {
      throw asChannelError(cause, 'MCP 通道列举工具失败（工具 ' + name + '）：')
    }

    const tool = tools.find((item) => isPlainObject(item) && item.name === name)
    if (tool === undefined) {
      const available = tools
        .filter((item) => isPlainObject(item))
        .map((item) => String(item.name))
        .join('、')
      throw new McpToolError(
        'MCP 服务端没有名为 ' + JSON.stringify(name) + ' 的工具。' +
          '该服务端提供的工具是：' + (available === '' ? '（空列表）' : available) + '。' +
          'Profile.tools[].name 必须与服务端 tools/list 里的名字一致，否则模型会去调一个不存在的工具。',
        { toolName: name, available }
      )
    }

    const filtered = filterArguments(tool.inputSchema, args)
    const required = isPlainObject(tool.inputSchema) && Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter((item) => typeof item === 'string')
      : []
    const missing = required.filter((key) => filtered.args[key] === undefined)
    if (missing.length > 0) {
      throw new McpToolError(
        'MCP 工具 ' + name + ' 缺少必填参数：' + missing.join('、') + '。' +
          '这些参数应当来自 Profile 的 argument_defaults 或本轮调用方参数；' +
          '运行时不会替模型猜一个值，因为猜错的口径会直接进结论。',
        { toolName: name, missing }
      )
    }

    const startedAt = highResNow()
    let result
    try {
      result = await connection.callTool(name, filtered.args)
    } catch (cause) {
      throw asChannelError(cause, 'MCP 工具 ' + name + ' 调用失败：')
    }
    const latencyMs = highResNow() - startedAt

    if (isPlainObject(result) && result.isError === true) {
      // isError 是 tools/call 的「业务失败」：工具跑了但没拿到证据。它不是协议错误，
      // 但也不能当空结果吞掉——那会让模型以为「本来就没有这条口径」。
      throw new McpToolError('MCP 工具 ' + name + ' 返回业务错误：' + firstTextContent(result), { toolName: name })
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
        droppedArguments: filtered.dropped,
        badLines: diagnostics.badLines.slice(),
        stderrTail: diagnostics.stderr.slice(-5),
        events: diagnostics.events.slice(-24)
      }
    }
  }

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
    await entry.connection.close()
  }

  return {
    invoke,
    listTools,
    close,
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
 * 从接入计划里的 server 条目构造描述（条目已锚定、env 已合并，直接使用）。
 * @param {object} server plan.mcpServers 里的条目。
 * @param {object} settings 执行器选项（只取超时与日志相关项）。
 * @returns {object} 归一化描述。
 */
export function descriptorFromServer(server, settings) {
  const options = isPlainObject(settings) ? settings : {}
  const transport = server.transport === 'http' ? 'http' : 'stdio'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_CALL_TIMEOUT_MS
  const shutdownTimeoutMs = Number.isFinite(options.shutdownTimeoutMs)
    ? options.shutdownTimeoutMs
    : DEFAULT_SHUTDOWN_TIMEOUT_MS
  const protocolVersion = isNonEmptyString(options.protocolVersion)
    ? options.protocolVersion.trim()
    : DEFAULT_PROTOCOL_VERSION

  if (transport === 'http') {
    const url = typeof server.url === 'string' ? server.url.trim() : ''
    if (url === '') throw new McpConfigError('MCP over HTTP 的 server 条目缺少 url：没有地址无法建立连接。')
    return {
      transport: 'http',
      url,
      headers: isPlainObject(server.headers) ? server.headers : {},
      protocolVersion,
      timeoutMs,
      shutdownTimeoutMs,
      env: {},
      key: 'http|' + url
    }
  }

  const command = typeof server.command === 'string' ? server.command.trim() : ''
  if (command === '') {
    throw new McpConfigError('MCP stdio 的 server 条目缺少 command：没有可执行文件就拉不起服务端。')
  }
  const args = Array.isArray(server.args) ? server.args.filter((item) => typeof item === 'string') : []
  const env = mergeEnv(server.env, options.providerEnv)
  const cwd = isNonEmptyString(options.cwd) ? options.cwd.trim() : null
  return {
    transport: 'stdio',
    command,
    commandText: command,
    args,
    cwd,
    env,
    protocolVersion,
    timeoutMs,
    shutdownTimeoutMs,
    key: ['stdio', command, args.join('\u0000'), cwd === null ? '' : cwd].join('|')
  }
}

/**
 * 关闭全部已登记的连接（宿主卸载时必须调）。
 * @returns {Promise<number>} 关闭的连接数。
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
  return entries.length
}

/**
 * 当前登记了几条连接（测试与诊断用）。
 * @returns {number} 连接数。
 */
export function activeConnectionCount() {
  return REGISTRY.size
}

/**
 * 渲染服务端描述用于日志。
 * @param {object} descriptor 归一化描述。
 * @returns {string} 简短描述。
 */
function describeKey(descriptor) {
  if (descriptor.transport === 'http') return descriptor.url
  return descriptor.commandText + ' ' + (Array.isArray(descriptor.args) ? descriptor.args.join(' ') : '')
}

/**
 * 取 CallToolResult 里的第一段文本，用于错误信息。
 * @param {object} result 工具结果。
 * @returns {string} 文本。
 */
function firstTextContent(result) {
  const content = isPlainObject(result) && Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (isPlainObject(block) && typeof block.text === 'string' && block.text.trim() !== '') {
      return block.text.trim()
    }
  }
  return '（服务端未给出错误正文）'
}

/**
 * 把任意异常包成带前缀的通道错误，保留原始类型信息。
 * @param {unknown} cause 原始异常。
 * @param {string} prefix 信息前缀。
 * @returns {Error} 通道错误。
 */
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

/**
 * 供适配器给子进程补目录用：返回一个可执行文件所在的目录（不读盘）。
 * @param {string} executable 可执行文件路径。
 * @returns {string} 目录。
 */
export function directoryOf(executable) {
  return dirname(typeof executable === 'string' ? executable : '')
}
