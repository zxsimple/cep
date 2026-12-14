/**
 * 统一错误类型（errors）：契约里点名的错误类型是跨语言判据，不能被随手改名。
 *
 * 【为什么错误类型要单列一个文件】
 * 适配器会按错误类型决定处置口径：MountConfigError 意味着「配置与运行时约定对不上」，
 * 只能拒绝启动，不能猜一个值继续跑；ProfileUnavailableError 意味着「这次没拿到」，
 * 可以 failOpen 整体降级；ProfileSchemaError 意味着「拿到了但读不懂」，同样拒绝启动。
 * 把类型定义散落在各模块里，改名时不会有人发现，只有线上的 failOpen 行为会悄悄变。
 *
 * 【为什么要暴露 code / status / allowContinue 这三个字段】
 * 这是跨包可识别的最小契约。宿主适配器里已经存在自己的一套错误类（例如
 * runtime/src/cep-client.js 的 CepApiError），SDK 抛出的同类错误在那边 instanceof
 * 不成立。如果判定只靠 instanceof，403/404 的 Fail-Closed 会退化成 failOpen：
 * 本该阻断的请求被当成「网络抖动」放过去，模型继续用错口径作答，而且没有任何报错。
 * 因此每个错误都带三个可读字段，并提供按形态判定的 isCepApiError / isCepUnavailableError
 * ——不依赖原型链，新旧两包的错误都能被正确归类。
 *
 * 【allowContinue 的方向】
 * false 表示「必须停」：配置错、版本不认识、CEP 明确拒绝。true 表示「可以继续」：
 * 通道没接通、CEP 这次不可达、工具业务失败。把这两类混成一种，后果是要么到处误降级，
 * 要么把一次网络抖动升级成整体失败。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

/** 错误码词表：跨包识别靠它，不是靠类名。 */
export const ERROR_CODES = Object.freeze({
  MOUNT_CONFIG: 'mount_config_error',
  PROFILE_SCHEMA: 'profile_schema_error',
  PROFILE_UNAVAILABLE: 'profile_unavailable',
  CEP_API: 'cep_api_error',
  CEP_UNAVAILABLE: 'cep_unavailable',
  CHANNEL: 'channel_error',
  MCP_CHANNEL: 'mcp_channel_error',
  MCP_CONFIG: 'mcp_config_error',
  MCP_TRANSPORT: 'mcp_transport_error',
  MCP_TOOL: 'mcp_tool_error',
  CLI_CHANNEL: 'cli_channel_error',
  CLI_CONFIG: 'cli_config_error',
  CLI_EXECUTION: 'cli_execution_error',
  CLI_OUTPUT: 'cli_output_error'
})

/**
 * 判断一个值是不是普通对象（非 null、非数组）。
 * @param {unknown} value 待判定的值。
 * @returns {boolean} 是普通对象时返回 true。
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

/**
 * SDK 错误基类：统一带上 code、status、allowContinue、details 四个可识别字段。
 */
export class CepSdkError extends Error {
  /**
   * 参数:
   *   message: 中文说明（全角标点）。
   *   init: {code, status, allowContinue, details}。
   */
  constructor(message, init) {
    super(message)
    const options = isPlainObject(init) ? init : {}
    this.name = 'CepSdkError'
    this.code = typeof options.code === 'string' && options.code !== '' ? options.code : 'cep_sdk_error'
    this.status = Number.isInteger(options.status) ? options.status : null
    this.allowContinue = options.allowContinue === true
    this.details = isPlainObject(options.details) ? options.details : {}
  }
}

/** 宿主无关的接入计划编译失败：Profile 写法与本运行时约定对不上。 */
export class MountConfigError extends CepSdkError {
  constructor(message, details) {
    super(message, { code: ERROR_CODES.MOUNT_CONFIG, allowContinue: false, details })
    this.name = 'MountConfigError'
  }
}

/** Profile 的形态或版本不符合本运行时的约定（拿到了但读不懂）。 */
export class ProfileSchemaError extends CepSdkError {
  constructor(message, details) {
    super(message, { code: ERROR_CODES.PROFILE_SCHEMA, allowContinue: false, details })
    this.name = 'ProfileSchemaError'
  }
}

/** 既拿不到 Profile，也没有可用的本地缓存（没拿到，不是读不懂）。 */
export class ProfileUnavailableError extends CepSdkError {
  constructor(message, cause) {
    super(message, {
      code: ERROR_CODES.PROFILE_UNAVAILABLE,
      allowContinue: true,
      details: cause === undefined ? {} : { cause: String(cause) }
    })
    this.name = 'ProfileUnavailableError'
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * CEP 明确拒绝（403 无 scope、404 无此场景、422 场景不可装载）。
 *
 * 支持两种构造形态：结构化 init（与既有宿主实现一致）与「信息加补充对象」。
 * 前者便于保留服务端的错误码与 allow_continue。
 */
export class CepApiError extends CepSdkError {
  constructor(messageOrInit, details) {
    const init = isPlainObject(messageOrInit)
      ? messageOrInit
      : { message: String(messageOrInit === undefined ? '' : messageOrInit), details }
    super(typeof init.message === 'string' && init.message !== '' ? init.message : 'CEP 拒绝了请求', {
      code: typeof init.code === 'string' && init.code !== '' ? init.code : ERROR_CODES.CEP_API,
      status: init.status,
      allowContinue: init.allowContinue === true,
      details: init.details
    })
    this.name = 'CepApiError'
    this.requestId = init.requestId === undefined ? null : init.requestId
  }
}

/** CEP 不可达（连不上、超时、DNS 失败、5xx）：这是「这次没拿到」，可回落缓存。 */
export class CepUnavailableError extends CepSdkError {
  constructor(message, cause) {
    super(message, {
      code: ERROR_CODES.CEP_UNAVAILABLE,
      allowContinue: true,
      details: cause === undefined ? {} : { cause: String(cause) }
    })
    this.name = 'CepUnavailableError'
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * 通道错误基类。
 *
 * 单独一层是为了让上层区分「通道没接通」（配置或环境问题）与「工具跑了但报错」
 * （业务问题）：前者要人去改配置，后者模型可以换个参数重试。
 */
export class ChannelError extends CepSdkError {
  constructor(message, code, details) {
    super(message, {
      code: typeof code === 'string' && code !== '' ? code : ERROR_CODES.CHANNEL,
      allowContinue: true,
      details
    })
    this.name = 'ChannelError'
    this.channel = null
  }
}

/** MCP 通道错误基类。 */
export class McpChannelError extends ChannelError {
  constructor(message, details) {
    super(message, ERROR_CODES.MCP_CHANNEL, details)
    this.name = 'McpChannelError'
    this.channel = 'mcp'
  }
}

/** MCP 配置类失败：缺命令、未知传输、root_hint 不认识。 */
export class McpConfigError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpConfigError'
    this.code = ERROR_CODES.MCP_CONFIG
  }
}

/** MCP 连接类失败：spawn 失败、握手失败、进程中途退出、请求超时。 */
export class McpTransportError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpTransportError'
    this.code = ERROR_CODES.MCP_TRANSPORT
  }
}

/** MCP 工具类失败：工具名不存在、必填参数缺失、服务端回 isError。 */
export class McpToolError extends McpChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'McpToolError'
    this.code = ERROR_CODES.MCP_TOOL
  }
}

/** CLI 通道错误基类。 */
export class CliChannelError extends ChannelError {
  constructor(message, details) {
    super(message, ERROR_CODES.CLI_CHANNEL, details)
    this.name = 'CliChannelError'
    this.channel = 'cli'
  }
}

/** CLI 配置类失败：命令为空、占位符不认识、参数模板形态不对。 */
export class CliConfigError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliConfigError'
    this.code = ERROR_CODES.CLI_CONFIG
  }
}

/** CLI 执行类失败：非零退出码、超时、启动失败。 */
export class CliExecutionError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliExecutionError'
    this.code = ERROR_CODES.CLI_EXECUTION
  }
}

/** CLI 输出类失败：stdout 不是 JSON。 */
export class CliOutputError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliOutputError'
    this.code = ERROR_CODES.CLI_OUTPUT
  }
}

/**
 * 按形态判定错误是不是「CEP 明确拒绝」。
 *
 * 判定顺序（任一成立即真）：
 *   1. 类名是 CepApiError（本包或别的包）；
 *   2. code 恰好是 cep_api_error；
 *   3. status 是 4xx（明确拒绝）；
 *   4. 以上都不成立但带有 errorType 标记。
 *
 * allowContinue 为 true 的错误一律不算：服务端已经明确说「可以继续」，
 * 再按 Fail-Closed 处理会让一次可降级的拒绝升级成整体失败。
 * @param {unknown} error 待判定的错误。
 * @returns {boolean} 是业务拒绝时返回 true。
 */
export function isCepApiError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.allowContinue === true) return false
  if (error.name === 'CepApiError') return true
  if (error.code === ERROR_CODES.CEP_API) return true
  if (error.errorType === ERROR_CODES.CEP_API) return true
  const status = statusOf(error)
  return status !== null && status >= 400 && status < 500
}

/**
 * 按形态判定错误是不是「CEP 不可达」。
 *
 * 判定顺序（任一成立即真）：类名是 CepUnavailableError、code 是 cep_unavailable、
 * status 是 5xx。网络层错误通常没有 status，由适配器按自己的传输层错误判断。
 * @param {unknown} error 待判定的错误。
 * @returns {boolean} 是不可达时返回 true。
 */
export function isCepUnavailableError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'CepUnavailableError') return true
  if (error.code === ERROR_CODES.CEP_UNAVAILABLE) return true
  if (error.errorType === ERROR_CODES.CEP_UNAVAILABLE) return true
  const status = statusOf(error)
  return status !== null && status >= 500
}

/**
 * 是否必须 Fail-Closed（阻断本次请求，不降级）。
 * @param {unknown} error 待判定的错误。
 * @returns {boolean} 必须阻断时返回 true。
 */
export function shouldFailClosed(error) {
  return isCepApiError(error)
}

/**
 * 把错误归类成三种处置口径之一，供适配器直接 switch。
 * @param {unknown} error 待判定的错误。
 * @returns {'api'|'unavailable'|'other'} 归类结果。
 */
export function classifyCepError(error) {
  if (isCepApiError(error)) return 'api'
  if (isCepUnavailableError(error)) return 'unavailable'
  return 'other'
}

/**
 * 取错误里的 HTTP 状态码（没有就返回 null）。
 * @param {unknown} error 错误对象。
 * @returns {number|null} 状态码。
 */
export function statusOf(error) {
  if (error === null || typeof error !== 'object') return null
  if (Number.isInteger(error.status)) return error.status
  if (isPlainObject(error.details) && Number.isInteger(error.details.status)) return error.details.status
  return null
}
