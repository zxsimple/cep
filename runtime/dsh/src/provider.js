/**
 * Provider 读取入口（provider）：保留经 CEP 代理的直读通道，其余通道已下沉到 SDK。
 *
 * 【为什么这个文件还在】
 * 改造后 mcp 与 cli 两条通道由 SDK 的执行器负责（connect、握手、拼参数、错误包装），
 * skill 通道由 SDK 的 loadSkillBodies 读正文、适配器注入稳定段。剩下唯一没有下沉的是
 * 「经 CEP 代理读 Provider」这条旧路：它需要本运行时的 capability 凭证与 cep-client 的
 * 传输层，而这两样都是宿主事实（别的实现可能根本不用 CEP 代理）。
 *
 * 【为什么还留着三条「拒绝」分支】
 * 一个能取数的入口如果对认不出的通道保持沉默，最坏的结果不是报错，而是静默降级：
 * 本该直连 mcp 的工具悄悄经 CEP 代理取数，调用链与日志全对不上。因此 mcp / cli 被误用到
 * 这里时明确说「执行器在 SDK 里」，skill 被当成取数通道调用时明确说「只提供行为指引」。
 * 这两条报错的价值在于把「用错了通道」与「通道坏了」区分开——后者会让人去查 Provider
 * 可达性，方向全错。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createJsonTransport } from './cep-client.js'

/**
 * 用途到 Provider 的固定映射。
 *
 * 键取自 Spec.sources[].purpose 的四个取值；relevant_memory 没有工具，记忆召回由 Provider
 * 在组装阶段内部完成，不暴露给模型。
 */
export const PROVIDER_BY_PURPOSE = Object.freeze({
  metric_definitions: 'metric_platform',
  business_semantics: 'ontology',
  historical_cases_and_sop: 'rag'
})

/** 工具名到 Provider 的固定映射（与 config/tools 的工具目录一一对应）。 */
export const PROVIDER_BY_TOOL = Object.freeze({
  query_metric: 'metric_platform',
  query_ontology: 'ontology',
  search_kb: 'rag'
})

/** scope 前缀到 Provider 的兜底映射。 */
const PROVIDER_BY_SCOPE_PREFIX = Object.freeze({
  metric: 'metric_platform',
  ontology: 'ontology',
  rag: 'rag'
})

/** 未声明通道时的缺省通道（向后兼容：等价于改造前的行为）。 */
export const DEFAULT_CHANNEL = 'http'

/**
 * 通道配置错误：Profile 里写了个认不出的通道，或通道与接入描述对不上。
 *
 * 单独一个类型：调用方要能区分「配置问题，必须人改」与「通道接通了但取数失败」。
 */
export class ChannelConfigError extends TypeError {
  constructor(message, details) {
    super(message)
    this.name = 'ChannelConfigError'
    this.details = details === undefined ? {} : details
  }
}

/**
 * Skill 被当成取数通道调用时的错误。
 *
 * 刻意单独一个类型：上层要能识别「这不是通道坏了，而是用错了通道」。若与普通取数失败
 * 混在一起，运维会去查 Provider 是否可达，方向全错。
 */
export class SkillNotInvocableError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'SkillNotInvocableError'
    this.channel = 'skill'
    this.details = details === undefined ? {} : details
  }
}

/**
 * 推导工具对应的 Provider 标识。
 *
 * 回退顺序：配置覆盖 → 工具名映射 → 用途映射 → scope 前缀。四级都推不出来时抛错而不是
 * 猜：取错 Provider 会拿到别的业务域的片段，比取不到更危险。
 * @param {object} input toolName、purpose、scope、overrides。
 * @returns {string} Provider 标识。
 * @throws {TypeError} 四级回退都推不出来时抛出。
 */
export function providerIdFor(input) {
  const source = input === null || input === undefined ? {} : input
  const overrides = source.overrides === null || source.overrides === undefined ? {} : source.overrides
  const toolName = typeof source.toolName === 'string' ? source.toolName : ''
  if (toolName !== '' && typeof overrides[toolName] === 'string' && overrides[toolName].trim() !== '') {
    return overrides[toolName].trim()
  }
  if (toolName !== '' && Object.hasOwn(PROVIDER_BY_TOOL, toolName)) {
    return PROVIDER_BY_TOOL[toolName]
  }
  const purpose = typeof source.purpose === 'string' ? source.purpose : ''
  if (purpose !== '' && Object.hasOwn(PROVIDER_BY_PURPOSE, purpose)) {
    return PROVIDER_BY_PURPOSE[purpose]
  }
  const scope = typeof source.scope === 'string' ? source.scope.trim() : ''
  if (scope !== '') {
    const prefix = scope.split(':')[0]
    if (Object.hasOwn(PROVIDER_BY_SCOPE_PREFIX, prefix)) {
      return PROVIDER_BY_SCOPE_PREFIX[prefix]
    }
  }
  throw new TypeError(
    '无法确定工具 ' + JSON.stringify(toolName) + ' 对应的 Provider：' +
      '工具名不在固定映射里，用途是 ' + JSON.stringify(purpose) + '，scope 是 ' + JSON.stringify(scope) + '。' +
      '请在运行时配置的 providerByTool 里显式指定，否则直连取数会取错业务域。'
  )
}

/**
 * 创建 Provider 读取入口。
 *
 * 参数:
 * options.cepBaseUrl / options.transport: CEP 地址或注入的传输通道。
 * options.capability: 凭证客户端（http 通道必填：要靠它拿 capability token）。
 * options.scopes: 配置里声明的能力域；工具未声明 scope 时用它兜底。
 * options.providerByTool: 工具名到 Provider 的显式覆盖。
 * options.toolProxy: 是否回落到旧的 /v1/tools/invoke（deprecated，默认 false）。
 * options.cepClient: 旧通道使用的客户端（toolProxy 为 true 时必填）。
 * options.timeoutMs: 单次请求超时，默认 15000。
 * options.fetchImpl: 注入的 fetch。
 * options.logger: 日志门面。
 *
 * 返回:
 * { read, resolveProviderId, resolveChannel, close, mode }。
 * @param {object} options 见上。
 * @returns {object} Provider 读取入口。
 */
export function createProviderClient(options) {
  const settings = options === null || options === undefined ? {} : options
  const transport =
    settings.transport === undefined || settings.transport === null
      ? createJsonTransport({
          baseUrl: settings.cepBaseUrl,
          timeoutMs: settings.timeoutMs === undefined ? 15000 : settings.timeoutMs,
          fetchImpl: settings.fetchImpl
        })
      : settings.transport
  const capability = settings.capability === undefined || settings.capability === null
    ? null
    : settings.capability
  const toolProxy = settings.toolProxy === true
  const cepClient = settings.cepClient === undefined || settings.cepClient === null ? null : settings.cepClient
  const logger = settings.logger === undefined || settings.logger === null
    ? { info: () => {}, warn: () => {} }
    : settings.logger
  const overrides = settings.providerByTool === null || settings.providerByTool === undefined
    ? {}
    : settings.providerByTool
  const configuredScopes = Array.isArray(settings.scopes) ? settings.scopes.slice() : []
  if (toolProxy) {
    logger.warn(
      'cepToolProxy 已开启：取数回落到 deprecated 的 /v1/tools/invoke（经 CEP 代理）。' +
        '这条路径保留了场景解析与组装，本次解耦收益不生效，仅用于迁移期兼容。'
    )
    if (cepClient === null) {
      throw new TypeError('cepToolProxy 为 true 时必须提供 cepClient，否则没有可用的回落通道。')
    }
  }
  /**
   * 解析某个工具对应的 Provider 标识（把配置覆盖表闭包进来）。
   * @param {object} input toolName、purpose、scope。
   * @returns {string} Provider 标识。
   */
  function resolveProviderId(input) {
    return providerIdFor({ ...input, overrides })
  }
  /**
   * 取数（只处理 http 通道与 deprecated 的代理回落）。
   *
   * mcp / cli / skill 三条通道在这一层明确拒绝：它们各有归属（SDK 执行器、SDK 正文加载），
   * 从这里静默回落只会得到一条「能跑但走错路」的链路。
   * @param {object} input toolName、purpose、constraints、task、scene、scope、channel、providerId。
   * @returns {Promise<object>} { providerId, purpose, fragments, filteredOut, latencyMs, warnings, channel }。
   */
  async function read(input) {
    const source = input === null || input === undefined ? {} : input
    const purpose = typeof source.purpose === 'string' ? source.purpose.trim() : ''
    const constraints =
      source.constraints !== null && typeof source.constraints === 'object' && !Array.isArray(source.constraints)
        ? source.constraints
        : {}
    const channelName = typeof source.channel === 'string' && source.channel.trim() !== ''
      ? source.channel.trim()
      : DEFAULT_CHANNEL
    if (channelName === 'mcp' || channelName === 'cli') {
      throw new ChannelConfigError(
        '工具 ' + JSON.stringify(typeof source.toolName === 'string' ? source.toolName : '') +
          ' 的通道是 ' + channelName + '：该通道的执行器属于 SDK（createMcpChannel / createCliChannel），' +
          '本入口只处理经 CEP 代理的 http 通道。把两者混在一起会让直连与代取两条链路悄悄互换。',
        { channel: channelName }
      )
    }
    if (channelName === 'skill') {
      throw new SkillNotInvocableError(
        '工具 ' + JSON.stringify(typeof source.toolName === 'string' ? source.toolName : '') +
          ' 声明的是 Skill 通道：该能力只提供行为指引，不提供取数。' +
          'Skill 的正文已在挂载期注入稳定段；取数应改走该 Provider 的 mcp 或 cli 通道。',
        { toolName: source.toolName }
      )
    }
    const providerId = typeof source.providerId === 'string' && source.providerId.trim() !== ''
      ? source.providerId.trim()
      : resolveProviderId({ toolName: source.toolName, purpose, scope: source.scope })
    const task = typeof source.task === 'string' ? source.task.trim() : ''
    if (task === '') {
      throw new TypeError('Provider 取数需要非空的任务原文：Provider 依赖它判断片段相关性。')
    }
    if (purpose === '') {
      throw new TypeError('Provider 取数需要非空的 purpose。')
    }
    if (toolProxy) {
      const result = await cepClient.invokeTool({
        task,
        purpose,
        constraints: Object.keys(constraints).length === 0 ? undefined : constraints
      })
      return { ...result, channel: 'proxy' }
    }
    if (capability === null) {
      throw new TypeError('http 通道需要 capability 客户端：没有凭证就无法经 CEP 在 Provider 侧做数据级 ACL。')
    }
    const scopes =
      typeof source.scope === 'string' && source.scope.trim() !== ''
        ? [source.scope.trim()]
        : configuredScopes
    const token = await capability.ensureToken(scopes, source.scene)
    if (token.degraded === true) {
      logger.warn(
        '本次取数使用未刷新的旧凭证（剩余有效期至 ' + token.expiresAtText + '）：' +
          '结果本身不受影响，但如果 CEP 持续不可达，凭证过期后取数就会失败。'
      )
    }
    const response = await transport.request('POST', '/v1/providers/' + encodeURIComponent(providerId) + '/read', {
      headers: { authorization: 'Bearer ' + token.token },
      body: { purpose, constraints, task }
    })
    const payload = response.payload === undefined ? {} : response.payload
    return {
      providerId: typeof payload.providerId === 'string' ? payload.providerId : providerId,
      purpose: typeof payload.purpose === 'string' ? payload.purpose : purpose,
      fragments: Array.isArray(payload.fragments) ? payload.fragments : [],
      filteredOut: typeof payload.filteredOut === 'number' ? payload.filteredOut : 0,
      latencyMs: typeof payload.latencyMs === 'number' ? payload.latencyMs : 0,
      warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
      channel: 'direct'
    }
  }
  return {
    read,
    resolveProviderId,
    /** 通道名归一化：本入口只认 http 与 deprecated 的代理回落。 */
    resolveChannel: (input) => {
      const source = input === null || input === undefined ? {} : input
      return typeof source.channel === 'string' && source.channel.trim() !== ''
        ? source.channel.trim()
        : DEFAULT_CHANNEL
    },
    close: async () => {
      // 本入口不持有长连接：每次取数都是一次 HTTP 往返。显式提供 close 是为了让
      // 上层对所有通道用同一种关停口径。
    },
    /** 当前取数通道模式，保留给既有日志与测试。 */
    get mode() {
      return toolProxy ? 'proxy' : 'direct'
    }
  }
}
