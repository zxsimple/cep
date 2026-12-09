/**
 * Provider 客户端（provider-client）：按 Profile 声明的通道接入 Provider。
 *
 * 【本次改造的主线：Provider 不是 HTTP 端点，而是有接入方式的能力源】
 *
 * 改造前这里只有一条路：运行时带着 CEP 签发的 capability token 去
 * POST /v1/providers/{id}/read，由 CEP 代取数据。那条路的隐含假设是「Provider
 * 只会被 CEP 访问」，于是「怎么接 Provider」也被锁在 CEP 里：换传输、换启动方式、
 * 换鉴权模型，都要先改 CEP。
 *
 * 改造后 Profile 下发的是接入方式本身：Profile.tools[].channel 与
 * Profile.tools[].channel_config（或在 Profile.providers[] 里按 provider_id 声明
 * 一次），运行时据此用宿主原生能力直连：
 *
 *   channel=mcp    按 channel_config 的传输（stdio 或 http）讲 MCP，直连 Provider；
 *   channel=cli    按 command 与 args_template 执行 Provider 的只读命令行工具；
 *   channel=http   保留旧路：POST /v1/providers/{id}/read（本地 fixtures 的调试通道）；
 *   channel=skill  不取数：它是行为指引，由挂载期注入稳定段（见 channels/skill.js）。
 *
 * 未声明 channel 时一律按 http 处理：向后兼容是硬要求，缺省行为必须与改造前
 * 完全一致，否则既有部署会在升级瞬间集体失效。
 *
 * 【capability token 为什么只在 channel=http 时需要】
 * 这一点必须写在代码里，否则后人会以为 mcp/cli 两条分支「漏掉了鉴权」而顺手补上。
 * CEP 的 capability token 表达的是「CEP 允许这个主体经它代理读取某个 Provider 的
 * 某个能力域」。mcp 与 cli 两条路根本不经过 CEP：运行时直接拉起/执行 Provider
 * 自己的接入程序，数据级 ACL 由 Provider 自己判（Profile 里 acl_mode=provider_side
 * 就是这个意思）。在这种情况下附带 CEP 的 token 不但无意义，还会让 Provider 误以为
 * 鉴权发生在 CEP 侧从而放松自己的检查——那才是真正的安全缺口。
 *
 * 【连接为什么按 provider_id 缓存】
 * Provider 的接入程序有启动成本（MCP 要起子进程并握手），每次调用都重来既慢又
 * 会把 Provider 侧的会话状态打散。因此通道实例按「通道 + provider_id + 接入描述」
 * 缓存复用；mcp 通道内部还按服务端描述再做一层去重，让三个共用同一个
 * mcp-server 的 Provider 只起一个进程。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createJsonTransport } from './cep-client.js'
import { create as createCliChannel } from './channels/cli.js'
import { create as createMcpChannel } from './channels/mcp.js'
import { SkillNotInvocableError } from './channels/skill.js'

/**
 * 用途到 Provider 的固定映射。
 *
 * 键取自 Spec.sources[].purpose 的四个取值（relevant_memory 没有工具，
 * 记忆召回由 Provider 在组装阶段内部完成，不暴露给模型）。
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

/**
 * 本运行时认识的通道清单。
 *
 * 顺序不承载优先级，只用于报错时告诉使用者「可以声明哪些」。
 * skill 在列内是刻意的：它确实是一个合法通道，只是不提供取数——
 * 这也正是它需要一句专门报错的原因。
 */
export const SUPPORTED_CHANNELS = Object.freeze(['http', 'mcp', 'cli', 'skill'])

/** 未声明通道时的缺省通道（向后兼容：等价于改造前的行为）。 */
export const DEFAULT_CHANNEL = 'http'

/**
 * 通道配置错误。
 *
 * 单独一个类型：调用方要能区分「Profile 里写了个我们不认识的通道」（配置问题，
 * 必须人改）与「通道接通了但取数失败」（环境或业务问题，可以重试）。
 */
export class ChannelConfigError extends TypeError {
  constructor(message, details) {
    super(message)
    this.name = 'ChannelConfigError'
    this.details = details === undefined ? {} : details
  }
}

/**
 * 推导工具对应的 Provider 标识。
 *
 * @param {object} input toolName、purpose、scope、overrides。
 * @returns {string} Provider 标识。
 * @throws {TypeError} 三级回退都推不出来时抛出（不猜）。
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
 * 解析一个工具要走哪条通道。
 *
 * 判定顺序：显式声明 → 缺省 http。空串与 undefined 一律当未声明，因为 Profile
 * 编译可能把小写以外的形态（null、空串）带进来，把它们当「未知通道」报错属于
 * 拿字段形态惩罚使用者。
 *
 * @param {object} input channel 字段。
 * @returns {string} 归一化后的通道名。
 * @throws {ChannelConfigError} 通道名不在清单里时抛出。
 */
export function resolveChannelName(input) {
  const source = input === null || input === undefined ? {} : input
  const raw = source.channel
  if (raw === undefined || raw === null) return DEFAULT_CHANNEL
  if (typeof raw !== 'string') {
    throw new ChannelConfigError(
      'Profile 声明的 channel 必须是字符串，收到 ' + JSON.stringify(typeof raw) + '。' +
        '可用的通道是 ' + SUPPORTED_CHANNELS.join('、') + '。'
    )
  }
  const channel = raw.trim().toLowerCase()
  if (channel === '') return DEFAULT_CHANNEL
  if (!SUPPORTED_CHANNELS.includes(channel)) {
    throw new ChannelConfigError(
      '不认识的取数通道 ' + JSON.stringify(raw) + '：本运行时支持的通道是 ' + SUPPORTED_CHANNELS.join('、') + '。' +
        '未知通道不能静默跳过——静默跳过会让模型以为「这个能力不存在」，' +
        '而实际原因是运行时还没接这个通道。请修正 Profile 的 channel 字段，或在运行时补上该通道的实现。',
      { channel: raw, supported: SUPPORTED_CHANNELS.slice() }
    )
  }
  return channel
}

/**
 * 判断一个值是不是非空对象（不含数组）。
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非空对象。
 */
function isNonEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
}

/**
 * 为某个工具找到它的接入描述。
 *
 * 优先用工具自己的 channel_config（最具体）；没有再按 provider_id 去
 * Profile.providers[] 里找同通道的那一条（同一 Provider 的多个工具共用一份接入
 * 描述时，Profile 只在 providers[] 里写一次）。
 *
 * @param {object} input channel、channelConfig、providerId、providers。
 * @returns {object} 接入描述（可能为空对象）。
 */
export function channelConfigFor(input) {
  const source = input === null || input === undefined ? {} : input
  if (isNonEmptyObject(source.channelConfig)) return source.channelConfig

  const providers = Array.isArray(source.providers) ? source.providers : []
  const providerId = typeof source.providerId === 'string' ? source.providerId : ''
  if (providerId === '') return {}

  const channel = typeof source.channel === 'string' ? source.channel : ''
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    if (provider.provider_id !== providerId) continue
    // 通道对不上时跳过：同一 Provider 可能同时声明 mcp 与 skill 两条，
    // 拿 skill 的 channel_config 去启动 mcp 会得到一条毫无意义的命令。
    if (channel !== '' && typeof provider.channel === 'string' && provider.channel !== channel) continue
    if (isNonEmptyObject(provider.channel_config)) return provider.channel_config
  }
  return {}
}

/**
 * 创建 Provider 客户端。
 *
 * 参数:
 *   options.cepBaseUrl: CEP 服务根地址（http 通道必填，或改传 transport）。
 *   options.transport: 注入的传输通道。
 *   options.capability: 凭证客户端（http 通道必填；mcp/cli 通道不需要）。
 *   options.scopes: 配置里声明的能力域；工具未声明 authz.scope 时用它兜底。
 *   options.providerByTool: 工具名到 Provider 的显式覆盖。
 *   options.toolProxy: 是否回落到旧的 /v1/tools/invoke（deprecated，默认 false）。
 *   options.cepClient: 旧通道使用的客户端（toolProxy 为 true 时必填）。
 *   options.timeoutMs: 单次请求超时，默认 15000。
 *   options.channelTimeoutMs: 通道（mcp/cli）单次调用超时，缺省沿用 timeoutMs。
 *   options.mcpRootOverride: 显式指定 mcp 通道 root_hint 的解析结果（测试用）。
 *   options.cliRootOverride: 显式指定 cli 通道 root_hint 的解析结果（测试用）。
 *   options.fetchImpl: 注入的 fetch。
 *   options.logger: 日志门面。
 *
 * 返回:
 *   { read, resolveProviderId, resolveChannel, close, mode, channels }。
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
  const cepBaseUrl = typeof settings.cepBaseUrl === 'string' ? settings.cepBaseUrl : ''
  const channelTimeoutMs = Number.isFinite(settings.channelTimeoutMs)
    ? settings.channelTimeoutMs
    : Number.isFinite(settings.timeoutMs)
      ? settings.timeoutMs
      : 15000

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
   * 已建立的通道实例，按「通道 + provider_id + 接入描述」缓存。
   *
   * 取值里带上接入描述是因为 Profile 可能在同一进程里切换场景（切到另一份缓存
   * Profile），两个场景对同一个 provider_id 完全可以声明不同的启动参数；
   * 只按 provider_id 缓存会让第二个场景拿到第一个场景的连接。
   */
  const channelCache = new Map()

  /**
   * 解析某个工具对应的 Provider 标识。
   * @param {object} input toolName、purpose、scope。
   * @returns {string} Provider 标识。
   */
  function resolveProviderId(input) {
    return providerIdFor({ ...input, overrides })
  }

  /** 取（或新建）通道实例。 */
  function channelFor(channelName, providerId, channelConfig, defaults) {
    const key = [channelName, providerId, safeSerialize(channelConfig)].join('|')
    const existing = channelCache.get(key)
    if (existing !== undefined) return existing

    // CEP 地址透给接入程序：MCP 服务端与 CLI 工具都按 CEP_BASE_URL 找服务。
    // 这属于「接入方式的一部分」，不是鉴权信息，因此不含任何凭证。
    const env = cepBaseUrl === '' ? {} : { CEP_BASE_URL: cepBaseUrl }

    let created
    if (channelName === 'mcp') {
      created = createMcpChannel({
        channelConfig,
        logger,
        env,
        timeoutMs: channelTimeoutMs,
        rootOverride: settings.mcpRootOverride,
        defaultArguments: defaults
      })
    } else {
      created = createCliChannel({
        channelConfig,
        logger,
        env,
        timeoutMs: channelTimeoutMs,
        rootOverride: settings.cliRootOverride,
        defaultArguments: defaults
      })
    }
    if (created === null || typeof created !== 'object') {
      throw new ChannelConfigError('通道 ' + channelName + ' 的 create 没有返回通道对象，无法取数。')
    }
    channelCache.set(key, created)
    logger.info(
      '已建立 ' + channelName + ' 通道：Provider=' + providerId +
        '，接入=' + safeSerialize(created.describe === undefined ? {} : created.describe())
    )
    return created
  }

  /**
   * 取数。
   *
   * 参数:
   *   input.toolName: 工具名（用于推导 Provider、按 schema 选参数与记日志）。
   *   input.purpose: 取数用途（交给 http 通道与 Provider 判断相关性）。
   *   input.constraints: 口径约束（对象）；非对象按空对象处理。
   *   input.task: 本轮任务原文（http 通道必填；mcp/cli 通道不使用）。
   *   input.scene: 当前场景名，凭证按场景绑定（http 通道使用）。
   *   input.scope: 该工具的 authz.scope；缺省时用配置里的 scopes。
   *   input.channel: Profile 声明的通道；缺省等价于 http。
   *   input.channelConfig: Profile 声明的接入描述。
   *   input.providers: Profile.providers[]，用于回退查接入描述。
   *   input.providerId: 显式 Provider 标识；缺省时按三级回退推导。
   *
   * 返回:
   *   { providerId, purpose, fragments, filteredOut, latencyMs, warnings, channel }。
   *   channel 取 http 通道的 direct/proxy，或 mcp、cli；便于事后核对走的是哪条路。
   */
  async function read(input) {
    const source = input === null || input === undefined ? {} : input
    const purpose = typeof source.purpose === 'string' ? source.purpose.trim() : ''
    const constraints =
      source.constraints !== null && typeof source.constraints === 'object' && !Array.isArray(source.constraints)
        ? source.constraints
        : {}

    // 场景级默认参数：Spec 的 rendering.tool_arguments 编译进 Profile.tools[]，
    // 用来补齐「本场景恒定」的必填参数（如本体查询的 domain）。
    // 单独取出来而不是塞进 constraints：constraints 是「调用约束」，会原样参与
    // 工具调用的参数筛选与留痕；默认参数是「实际要发出去的值」，两者混在一起
    // 会让 require_source_uri 这类约束被当成参数发给 MCP 服务端，被判非法。
    const toolArgumentDefaults =
      source.argumentDefaults !== null &&
      typeof source.argumentDefaults === 'object' &&
      !Array.isArray(source.argumentDefaults)
        ? source.argumentDefaults
        : {}

    const channelName = resolveChannelName(source)

    // Skill 通道不是取数通道：它只交付行为指引（已作为稳定段注入）。
    // 在这里明确报错而不是回落到别的通道，是因为「回落」会让一次错误的 Profile
    // 配置悄悄变成一个能跑但取错东西的配置——那比直接失败难查得多。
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

    // mcp 与 cli：直连 Provider，不需要 CEP 凭证（数据级 ACL 由 Provider 自己做）。
    if (channelName === 'mcp' || channelName === 'cli') {
      const channelConfig = channelConfigFor({
        channel: channelName,
        channelConfig: source.channelConfig,
        providerId,
        providers: source.providers
      })
      if (!isNonEmptyObject(channelConfig)) {
        throw new ChannelConfigError(
          '工具 ' + JSON.stringify(source.toolName) + ' 的通道是 ' + channelName +
            '，但 Profile 没有下发对应的 channel_config（也没有在 providers[] 里按 provider_id ' +
            JSON.stringify(providerId) + ' 声明）。' +
            '没有接入描述就无法确定要启动什么程序、走什么传输，运行时不会猜一个。',
          { channel: channelName, providerId }
        )
      }

      // 默认参数的来源有两处，合并成一份：
      //   ① Profile.tools[].argument_defaults —— Spec 的 rendering.tool_arguments
      //      编译而来，是场景级常量（例如本体查询的 domain 在本场景恒定）。
      //   ② channel_config.default_arguments —— 接入描述自带的默认值。
      // 合并时后者不覆盖前者：Spec 是业务裁决出来的场景事实，接入描述是技术配置，
      // 冲突时以业务为准。两处都不给时为空对象，运行时的选参逻辑照常报缺参。
      //
      // 没有这个合并，MCP 工具里那些「本场景恒定的必填参数」就没人补，
      // 调用会直接抛缺参——工具在清单里看着可用，实际一个都调不动。
      const argumentDefaults = isNonEmptyObject(toolArgumentDefaults)
        ? toolArgumentDefaults
        : {}
      const channelDefaults = isNonEmptyObject(channelConfig.default_arguments)
        ? channelConfig.default_arguments
        : {}
      const mergedDefaults = { ...channelDefaults, ...argumentDefaults }
      // {task} 占位符替换：Spec 的 rendering.tool_arguments 允许把「必须由本轮任务
      // 生成」的参数写成 {task}（例如知识库检索的 query）。不替换的话会把字面量
      // {task} 当作检索词发给服务端——检索结果为空，而没有人会怀疑是占位符没展开。
      //
      // 只做一级替换，不递归：参数值是配置里的常量或本轮任务文本，不存在嵌套。
      // 任务文本缺省时保持原样并在告警里说明，而不是替换成空串——
      // 空串会让检索变成「全库扫描」，比失败更难发现。
      const taskText = typeof source.task === 'string' ? source.task : ''
      const defaults = {}
      const unexpanded = []
      for (const [key, value] of Object.entries(mergedDefaults)) {
        if (typeof value === 'string' && value.includes('{task}')) {
          if (taskText === '') {
            defaults[key] = value
            unexpanded.push(key)
          } else {
            defaults[key] = value.split('{task}').join(taskText)
          }
        } else {
          defaults[key] = value
        }
      }
      const substitutionWarnings = unexpanded.length === 0
        ? []
        : [
            '工具 ' + String(source.toolName) + ' 的默认参数 ' + unexpanded.join('、') +
              ' 含 {task} 占位符，但本轮没有任务文本可替换，将原样发出。'
          ]
      const channel = channelFor(channelName, providerId, channelConfig, defaults)

      let result
      try {
        result = await channel.invoke(
          typeof source.toolName === 'string' ? source.toolName : '',
          constraints
        )
      } catch (error) {
        // 通道错误原样上抛：上层（工具 execute）要能把「取数失败」如实交给模型。
        throw error
      }

      return {
        providerId,
        purpose: purpose === '' ? null : purpose,
        fragments: Array.isArray(result.fragments) ? result.fragments : [],
        filteredOut: typeof result.filteredOut === 'number' ? result.filteredOut : 0,
        latencyMs: typeof result.latencyMs === 'number' ? result.latencyMs : 0,
        warnings: (Array.isArray(result.warnings) ? result.warnings : []).concat(substitutionWarnings),
        channel: channelName,
        handshake: result.handshake === undefined ? undefined : result.handshake,
        diagnostics: result.diagnostics === undefined ? undefined : result.diagnostics
      }
    }

    // ---- 以下为 http 通道（含 deprecated 的代理回落），行为与改造前一致 ----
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

    if (capability === null || capability === undefined) {
      // 只有 http 通道需要它。这条检查放在分支内而不是工厂入口，
      // 是因为 mcp/cli 的两条路根本不与 CEP 鉴权发生关系（见文件头说明）。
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

  /**
   * 释放本客户端持有的全部通道资源。
   *
   * 【为什么这里不调 mcp 的 shutdownAll】
   * shutdownAll 的语义是「进程级关停」：把注册表里所有连接一并关掉。一个客户端
   * 的 close 只是「我不再用了」，同一进程里可能还有别的客户端/别的场景持有同一个
   * MCP 服务端的连接，强制清空会把它们一起掐死。因此这里只归还本客户端持有的
   * 引用；真正的进程级清理由插件卸载路径（index.js）负责。
   */
  async function close() {
    const entries = [...channelCache.values()]
    channelCache.clear()
    for (const channel of entries) {
      if (typeof channel.close !== 'function') continue
      try {
        await Promise.resolve(channel.close())
      } catch (error) {
        logger.warn('关闭通道失败（继续释放其余通道）：' + describeCause(error))
      }
    }
  }

  /** 当前取数通道，用于诊断与测试；http 缺省时与改造前一致。 */
  function resolveChannel(input) {
    return resolveChannelName(input)
  }

  return {
    read,
    resolveProviderId,
    resolveChannel,
    close,
    /** 当前取数通道模式（http/proxy），保留给既有日志与测试。 */
    get mode() {
      return toolProxy ? 'proxy' : 'direct'
    },
    /** 已建立的通道实例数，用于诊断「提供了几个接入」。 */
    get channels() {
      return [...channelCache.keys()]
    }
  }
}

/** 安全序列化（循环引用或 BigInt 时不抛错）。 */
function safeSerialize(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 把任意抛出物渲染成一句话。 */
function describeCause(cause) {
  if (cause instanceof Error) return cause.name + '：' + cause.message
  return String(cause)
}
