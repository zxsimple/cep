/**
 * 最小 MCP 协议实现（JSON-RPC 2.0 over stdio）。
 *
 * 只实现本服务端真正会收到的那几个方法：initialize、notifications/initialized、
 * tools/list、tools/call、ping。不引入 MCP SDK 是刻意的：CEP 的 MCP 通道要能被
 * 任意宿主以「一个目录、零依赖」挂起来，多一个依赖就多一份装不上的风险。
 *
 * 【帧格式】
 * 单行 NDJSON：每行一个完整的 JSON-RPC 对象，换行即帧边界。stdout 只写协议帧，
 * 任何日志与诊断一律走 stderr——往 stdout 打一行日志就会让客户端把那一行当成
 * 畸形帧丢掉，甚至直接判定服务端协议损坏并把它摘掉。这是 MCP 服务端最常见的
 * 故障，因此本模块把「写帧」收成一个函数，其他模块没有别的出口可写 stdout。
 *
 * 【通知不回帧】
 * 带 id 的是请求，必须回一帧；不带 id 的是通知（例如 notifications/initialized），
 * 回帧反而违规。因此 handle 返回值是「要写的帧或 null」，而不是「一定有帧」。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。本文件不使用反引号
 * 与模板字符串。
 */

/** JSON-RPC 版本号，固定 2.0。 */
export const JSONRPC_VERSION = '2.0'

/**
 * 默认协商版本。
 *
 * 客户端请求里带了 protocolVersion 就原样回它——MCP 的版本协商是「服务端接受
 * 客户端提议的版本」，服务端擅自回一个自己偏好的版本会让客户端认为协商失败。
 * 客户端没带时才用这个默认值（2024-11-05 是当前生态里接受度最广的一版）。
 */
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

/** JSON-RPC 标准错误码。 */
export const ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
})

/**
 * JSON-RPC 错误对象。
 *
 * 只用于「协议层」失败：方法不存在、参数形态不对、帧解析不了。工具执行失败的
 * 语义完全不同——那是 tools/call 成功返回一个 isError 为 true 的结果，
 * 因为它表达的是「工具跑了但没拿到证据」，而不是「你这条 JSON-RPC 请求不合法」。
 * 混用会让宿主的错误处理分支错位：协议错误通常重试或断开，工具错误则要继续对话。
 */
function rpcError(code, message, data) {
  const error = { code, message }
  if (data !== undefined) {
    error.data = data
  }
  return error
}

/**
 * 创建帧写入器。
 *
 * 写帧只有这一条路径：JSON.stringify 天然把字符串里的换行转义成 \n，因此每个
 * 对象一定落在单行内。stream.write 之后不再套任何格式化，避免意外多出换行。
 *
 * 参数:
 *   stream: 可写流，通常是 process.stdout。
 *   onError: 写失败时的回调（例如管道已被宿主关闭）；缺省时忽略错误。
 * 返回:
 *   { write }。
 */
export function createFrameWriter(stream, onError) {
  if (stream === null || typeof stream !== 'object' || typeof stream.write !== 'function') {
    throw new TypeError('createFrameWriter 需要一个可写流（通常是 process.stdout）')
  }

  return {
    /**
     * 写一帧。
     *
     * 参数:
     *   message: 一个 JSON-RPC 对象。
     * 返回:
     *   是否写入成功。
     */
    write(message) {
      let line
      try {
        line = JSON.stringify(message) + '\n'
      } catch (cause) {
        // 序列化失败说明帧里有循环引用一类的结构，这属于实现缺陷；回一句话
        // 也比让整个进程抛出去好——进程一崩，宿主就再也调不动这个服务端了。
        if (typeof onError === 'function') {
          onError(cause)
        }
        return false
      }

      try {
        // 用同步写语义即可：Node 对管道/文件的 stdout 写入是排队的，
        // 缓冲区满时会背压，但这里单帧很小，不会因为背压丢帧。
        stream.write(line)
      } catch (cause) {
        if (typeof onError === 'function') {
          onError(cause)
        }
        return false
      }
      return true
    }
  }
}

/** 判断一个值是不是「非空字符串」。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

/**
 * 创建协议处理器。
 *
 * 参数:
 *   options.serverInfo: { name, version }，用于 initialize 回帧。
 *   options.listTools: 无参函数，返回 [{ name, description, inputSchema }]。
 *   options.callTool: (name, args) => Promise<{ isError, text }>；由工具层实现，
 *       本模块只负责把它包装成 MCP 的 content 结构。
 *   options.onLog: 诊断输出回调，参数是一行字符串；缺省时丢到 stderr。
 * 返回:
 *   { handle }：handle(message) 返回要写的帧对象，或 null 表示不回帧。
 */
export function createProtocol(options) {
  const settings = options && typeof options === 'object' ? options : {}

  const serverInfo =
    settings.serverInfo !== null && typeof settings.serverInfo === 'object'
      ? settings.serverInfo
      : { name: 'cep-mcp-server', version: '0.0.0' }

  if (typeof settings.listTools !== 'function') {
    throw new TypeError('createProtocol 需要 listTools 函数')
  }
  if (typeof settings.callTool !== 'function') {
    throw new TypeError('createProtocol 需要 callTool 函数')
  }

  const listTools = settings.listTools
  const callTool = settings.callTool
  const onLog =
    typeof settings.onLog === 'function'
      ? settings.onLog
      : (line) => process.stderr.write('[cep-mcp-server] ' + line + '\n')

  /** 校验一帧是否是可处理的 JSON-RPC 请求/通知，返回错误字符串或 null。 */
  function validateEnvelope(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return '帧必须是一个 JSON 对象'
    }
    if (message.jsonrpc !== JSONRPC_VERSION) {
      return 'jsonrpc 字段必须是 ' + JSONRPC_VERSION
    }
    if (!isNonEmptyString(message.method)) {
      return 'method 字段必须是非空字符串'
    }
    return null
  }

  /** 把工具层的 { isError, text } 包成 MCP 的 CallToolResult。 */
  function toCallToolResult(outcome) {
    const safe = outcome !== null && typeof outcome === 'object' ? outcome : {}
    const text = typeof safe.text === 'string' ? safe.text : ''
    const result = { content: [{ type: 'text', text }] }
    // isError 只在 true 时出现：MCP 把它定义成可选布尔量，成功时省略能少一类
    // 「显式 false 被某些客户端当成异常」的兼容问题。
    if (safe.isError === true) {
      result.isError = true
    }
    return result
  }

  /** 处理 tools/call。params 形态不对回协议错误；工具错误走 isError 回帧。 */
  async function handleToolsCall(id, params) {
    const source = params !== null && typeof params === 'object' ? params : {}
    const name = source.name
    if (!isNonEmptyString(name)) {
      return { jsonrpc: JSONRPC_VERSION, id, error: rpcError(ERROR_CODES.INVALID_PARAMS, 'tools/call 需要非空的 params.name') }
    }

    const rawArguments = source.arguments
    if (rawArguments !== undefined && rawArguments !== null && typeof rawArguments !== 'object') {
      return {
        jsonrpc: JSONRPC_VERSION,
        id,
        error: rpcError(ERROR_CODES.INVALID_PARAMS, 'tools/call 的 params.arguments 必须是对象')
      }
    }
    const args = rawArguments === undefined || rawArguments === null ? {} : rawArguments

    let outcome
    try {
      outcome = await callTool(name, args)
    } catch (cause) {
      // 工具层理论上自己会兜住异常并回 isError；走到这里说明连兜底都失败了。
      // 仍然回 tools/call 的成功帧 + isError，而不是协议错误：一次取数没成功
      // 不该让宿主认为自己发错了请求，更不该让它因此断开连接。
      const message = cause instanceof Error ? cause.message : String(cause)
      onLog('tools/call ' + name + ' 抛出未捕获异常：' + message)
      outcome = { isError: true, text: '工具执行时发生内部错误：' + message }
    }

    return { jsonrpc: JSONRPC_VERSION, id, result: toCallToolResult(outcome) }
  }

  return {
    /**
     * 处理一帧已解析的消息。
     *
     * 参数:
     *   message: 已 JSON.parse 的输入帧。
     * 返回:
     *   要写回的对象；null 表示这是通知，不回帧。
     */
    async handle(message) {
      const invalid = validateEnvelope(message)
      if (invalid !== null) {
        // 通知形态不合法时找不到可回的 id，按 null 回一帧错误是 JSON-RPC 允许的
        // 做法（请求方的 id 未知就填 null）。
        const id = message !== null && typeof message === 'object' ? message.id : undefined
        return {
          jsonrpc: JSONRPC_VERSION,
          id: id === undefined ? null : id,
          error: rpcError(ERROR_CODES.INVALID_REQUEST, '非法的 JSON-RPC 帧：' + invalid)
        }
      }

      // 没有 id 就是通知：无论认不认识都不回帧，否则客户端会收到一个没有对应
      // 请求的响应，部分实现会直接判定协议错乱。
      const isNotification = message.id === undefined || message.id === null
      const id = message.id

      switch (message.method) {
        case 'initialize': {
          if (isNotification) {
            return null
          }
          const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
          const requested = params.protocolVersion
          const protocolVersion = isNonEmptyString(requested) ? requested : DEFAULT_PROTOCOL_VERSION

          onLog('initialize：客户端 ' + JSON.stringify(params.clientInfo || {}) + '，协商版本 ' + protocolVersion)

          return {
            jsonrpc: JSONRPC_VERSION,
            id,
            result: {
              protocolVersion,
              // 只声明 tools 一项能力：本服务端没有资源、提示词、采样，
              // 声明了却实现不了会让客户端在调用时才发现，属于契约撒谎。
              capabilities: { tools: {} },
              serverInfo: {
                name: typeof serverInfo.name === 'string' ? serverInfo.name : 'cep-mcp-server',
                version: typeof serverInfo.version === 'string' ? serverInfo.version : '0.0.0'
              }
            }
          }
        }

        case 'notifications/initialized':
          // 客户端握手完成的确认，无 id、不回帧。
          onLog('客户端握手完成（notifications/initialized）')
          return null

        case 'ping':
          if (isNotification) {
            return null
          }
          return { jsonrpc: JSONRPC_VERSION, id, result: {} }

        case 'tools/list': {
          if (isNotification) {
            return null
          }
          let tools
          try {
            tools = listTools()
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause)
            onLog('tools/list 失败：' + message)
            return { jsonrpc: JSONRPC_VERSION, id, error: rpcError(ERROR_CODES.INTERNAL_ERROR, '列举工具失败：' + message) }
          }
          return {
            jsonrpc: JSONRPC_VERSION,
            id,
            result: { tools: Array.isArray(tools) ? tools : [] }
          }
        }

        case 'tools/call': {
          if (isNotification) {
            // 通知形态的 tools/call 没有可回的 id，执行了也没人收结果；
            // 记录一笔以便排查，但不回帧（回了才违规）。
            onLog('收到通知形态的 tools/call，已忽略：' + String(message.params && message.params.name))
            return null
          }
          return handleToolsCall(id, message.params)
        }

        default:
          if (isNotification) {
            onLog('收到未知通知，已忽略：' + message.method)
            return null
          }
          return {
            jsonrpc: JSONRPC_VERSION,
            id,
            error: rpcError(ERROR_CODES.METHOD_NOT_FOUND, '不支持的方法：' + message.method)
          }
      }
    }
  }
}

/**
 * 把一行原始文本解析成一帧。
 *
 * 解析失败时返回一个可直接写回的 parse error 帧，而不是抛错：一行脏数据不该
 * 终止整条 stdio 连接。空行（含纯空白）返回 null，属于合法的无内容行。
 *
 * 参数:
 *   line: 单行文本。
 * 返回:
 *   { message } 或 { errorFrame } 或 null。
 */
export function parseFrame(line) {
  if (typeof line !== 'string') {
    return null
  }
  if (line.trim() === '') {
    return null
  }

  try {
    return { message: JSON.parse(line) }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return {
      errorFrame: {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: rpcError(ERROR_CODES.PARSE_ERROR, '无法解析为 JSON：' + message)
      }
    }
  }
}
