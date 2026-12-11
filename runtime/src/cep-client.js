/**
 * CEP HTTP 客户端（cep-client）：Runtime 侧访问 CEP 服务的唯一网络出口。
 *
 * 零依赖、纯 ESM，只依赖全局 fetch 与 AbortSignal。每条接口只做三件事——拼请求、校验
 * 错误体形态、把响应顶层的 snake_case 键翻成 camelCase。任何业务判断都不在这里做：
 * 场景该不该澄清、结果该不该降级，都由 CEP 侧的 ErrorSpec 与 Bundle 决定。
 *
 * 【为什么必须把「不可达」与「业务错误」分成两个异常类型】
 * 这两类失败对调用方的处置完全相反：
 * 1. 业务错误（CepApiError）是 CEP 明确给出的一条结论。SCENE_AMBIGUOUS 要回问用户，
 * SPEC_VERSION_INVALID 要人去修配置，UPSTREAM_CONTENT_TAINTED 要求丢弃来源里的
 * 指令。这些必须原样向上暴露——一旦被吞掉或改写成「降级继续」，Agent 就会在没有
 * 场景、没有关键来源的情况下继续推理，产出一份看起来正常、实际不可审计的结论。
 * 2. 不可达（CepUnavailableError）是「这次没问出答案」。连接被拒、DNS 失败、超时都属
 * 这一类，CEP 没有给出任何业务结论，因此可以按平台策略走无上下文兜底。
 * 若把不可达抛成业务错误，调用方会去查一个不存在的错误码；若把业务错误抛成不可达，
 * 调用方会重试、降级、然后带着错误的前提继续分析。两个方向都会污染审计链。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。本文件不使用反引号与
 * 模板字符串，避免在 JSON / YAML 里嵌入时产生转义歧义。
 */

/** 未分类或无法解析的错误体统一使用的码。 */
const UNPARSEABLE_CODE = 'UNPARSEABLE_ERROR'

/** 映射表里没有该错误码时返回的处置动作。 */
const ACTION_UNKNOWN = 'unknown'

/**
 * CEP 十二个统一错误码到处置动作的映射。
 *
 * 这张表是调用方唯一需要的「下一步做什么」：只看 code 就能决定动作，不必解析中文
 * message。十二个码一个不多一个不少，与 cep.core.errors.CEPErrorCode 严格对齐；新增
 * 错误码时两边必须同步，否则调用方会拿到 unknown 而去猜。
 *
 * 相邻两个码容易被混为一谈，这里写明边界：
 * - SCENE_AMBIGUOUS 与 SCENE_UNRESOLVED 的动作都是回问用户，但前者要在多个并列候选里
 * 选一个，后者要用户补一个场景名；
 * - SPEC_VERSION_INVALID 是 fix_config（问题在服务端配置资产，重试无意义），
 * RUNTIME_CONTRACT_MISMATCH 是 fix_runtime（问题在运行时这一侧）；
 * - CRITICAL_CONTEXT_MISSING 是 supply_source（缺的是一份关键来源），
 * BUDGET_EXCEEDED 是 adjust_budget（来源在，但装不进预算）。
 */
const SUGGESTED_ACTIONS = Object.freeze({
  AUTH_INVALID: 'reauthenticate',
  PERMISSION_DENIED: 'request_permission',
  SCENE_AMBIGUOUS: 'clarify_scene',
  SCENE_UNRESOLVED: 'clarify_scene',
  SPEC_VERSION_INVALID: 'fix_config',
  CRITICAL_CONTEXT_MISSING: 'supply_source',
  METRIC_DEFINITION_CONFLICT: 'await_ruling',
  PROVIDER_TIMEOUT: 'retry_later',
  PROVIDER_UNAVAILABLE: 'retry_later',
  BUDGET_EXCEEDED: 'adjust_budget',
  RUNTIME_CONTRACT_MISMATCH: 'fix_runtime',
  UPSTREAM_CONTENT_TAINTED: 'sanitize_source'
})

/**
 * CEP 返回的业务错误：CEP 已经给出结论的唯一形态。
 *
 * 响应体是标准错误体（含 error 对象），或响应体形态不符合契约（UNPARSEABLE_ERROR）。
 * 字段名沿用 CEP 的语义，只把 allow_continue 与 request_id 转成 camelCase。
 */
export class CepApiError extends Error {
  constructor(init) {
    const options = init && typeof init === 'object' ? init : {}
    const code =
      typeof options.code === 'string' && options.code !== '' ? options.code : UNPARSEABLE_CODE
    const message =
      typeof options.message === 'string' && options.message !== ''
        ? options.message
        : 'CEP 返回了未分类错误（错误码 ' + code + '）'
    super(message)
    this.name = 'CepApiError'
    this.code = code
    this.status = typeof options.status === 'number' ? options.status : null
    // 只认真正的布尔值：缺失或形态不对时按 Fail Closed 处理，宁可多问一次
    // 也不要因为一个畸形字段就放行继续分析。
    this.retryable = options.retryable === true
    this.allowContinue = options.allowContinue === true
    this.details =
      options.details !== null && typeof options.details === 'object' ? options.details : {}
    this.requestId = options.requestId === undefined ? null : options.requestId
  }
  get suggestedAction() {
    return Object.hasOwn(SUGGESTED_ACTIONS, this.code) ? SUGGESTED_ACTIONS[this.code] : ACTION_UNKNOWN
  }
}

/**
 * 逐层寻找底层异常里的诊断码（例如 ECONNREFUSED、ENOTFOUND）。
 *
 * 为什么要往下钻一层：Node 的 fetch 把真实的网络错误包成 TypeError('fetch failed')，真正
 * 的原因在 cause 链更深处。只记录最外层 message 时，日志里只剩「fetch failed」——它无法
 * 区分「端口没开」「DNS 解析不了」「证书不认」，而这三者的处置完全不同。
 * 只认字符串码：DOMException 的 code 是数字，混进来只会让日志多一个无意义的数字。
 * 深度上限 4 是为了防御环形 cause 链（异常对象允许自引用）。
 * @param {unknown} cause 底层异常。
 * @returns {string|null} 诊断码；找不到时返回 null。
 */
function findErrorCode(cause) {
  let current = cause
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== 'object') {
      return null
    }
    if (typeof current.code === 'string' && current.code !== '') {
      return current.code
    }
    current = current.cause
  }
  return null
}

/**
 * 把底层异常压成一段可读说明，供不可达错误的信息使用。
 * @param {unknown} cause 底层异常。
 * @returns {string} 可读说明（为空串表示没有可用信息）。
 */
function describeCause(cause) {
  if (!(cause instanceof Error)) {
    return ''
  }
  const text = typeof cause.message === 'string' && cause.message !== '' ? cause.message : cause.name
  const code = findErrorCode(cause)
  return code === null ? '：' + text : '：' + text + ' [' + code + ']'
}

/**
 * CEP 不可达（连不上、超时、DNS 失败）：这是「这次没拿到」，不是 CEP 的结论。
 *
 * 调用方可以据此降级继续，但必须把「本次上下文缺失」说清楚，否则会得到一份看起来
 * 完整、实际没有 CEP 支撑的结论。
 */
export class CepUnavailableError extends Error {
  constructor(init) {
    const options = init && typeof init === 'object' ? init : {}
    const reason = options.reason === 'timeout' ? 'timeout' : 'network'
    const url = typeof options.url === 'string' ? options.url : 'CEP 服务'
    const cause = options.cause
    const summary = describeCause(cause)
    super('无法连接 ' + url + '（' + reason + '）' + summary, { cause })
    this.name = 'CepUnavailableError'
    this.reason = reason
    this.url = typeof options.url === 'string' ? options.url : null
    // 显式赋值一次：即使运行时不支持 Error 的 cause 选项，也能从属性上读到它。
    this.cause = cause
  }
}

/**
 * 把顶层键从 snake_case 翻译成 camelCase。
 *
 * 只动第一层：bundle、decision 这类嵌套对象是 CEP 的产物结构，递归改名会让「原样透传」
 * 的承诺失效——审计要能看到 CEP 到底发了什么字段。数组与标量原样返回。
 * @param {unknown} value 响应体。
 * @returns {unknown} 翻译后的对象。
 */
function camelizeTopLevel(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value
  }
  const result = {}
  for (const key of Object.keys(value)) {
    result[toCamelCase(key)] = value[key]
  }
  return result
}

/**
 * 单个键的 snake_case 到 camelCase 转换；没有下划线时原样返回。
 * @param {string} key 原始键名。
 * @returns {string} 转换结果。
 */
function toCamelCase(key) {
  if (!key.includes('_')) {
    return key
  }
  const parts = key.split('_')
  let result = parts[0]
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === '') {
      continue
    }
    result += part[0].toUpperCase() + part.slice(1)
  }
  return result
}

/**
 * 解析响应正文：空正文按 null 处理，解析失败返回一个可识别的失败标记。
 *
 * 不直接抛错：调用方需要区分「正文不是 JSON」与「JSON 但不是对象」两种形态，而这两种
 * 都属于「服务端回了不符合契约的东西」，处置相同（记 UNPARSEABLE_ERROR）。
 * @param {string} raw 响应正文。
 * @returns {{ok: boolean, value: unknown}} 解析结果。
 */
function parseJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined
  }
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * 归一化服务根地址：去首尾空白与尾斜杠，空值抛 TypeError。
 *
 * 去尾斜杠是为了不拼出双斜杠路径：某些网关会把 //v1/x 判成另一个资源。
 * @param {unknown} value 原始地址。
 * @returns {string} 归一化后的地址。
 * @throws {TypeError} 地址缺失或为空时抛出。
 */
function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('createCepClient 需要非空的 baseUrl，例如 http://127.0.0.1:8080')
  }
  return value.trim().replace(/\/+$/, '')
}

/**
 * 造一个超时信号：优先用 AbortSignal.timeout，缺失时退回 setTimeout 加 AbortController。
 * @param {number} timeoutMs 超时毫秒数。
 * @returns {{signal: AbortSignal, clear: Function}} 信号与清理函数。
 */
function createTimeoutSignal(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined
  }
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return undefined
  }
  return AbortSignal.timeout(timeoutMs)
}

/**
 * 判断响应是否属于成功区间（2xx 或调用方显式放行的状态码）。
 * @param {object} response fetch 响应。
 * @returns {boolean} 是否成功。
 */
function isOkResponse(response) {
  if (response.ok === true) {
    return true
  }
  return typeof response.status === 'number' && response.status >= 200 && response.status < 300
}

/**
 * 创建 JSON 传输通道：所有 CEP 端点的唯一实现。
 *
 * 参数:
 * options.baseUrl: CEP 服务根地址（必填）。
 * options.timeoutMs: 单次请求超时，默认 15000。
 * options.fetchImpl: 注入的 fetch，测试用它隔离网络。
 * options.headers: 每次请求都附加的头（例如主体引用）。
 *
 * 返回:
 * { request(method, path, init) }：init 支持 headers、body、acceptStatuses、camelize。
 * 业务错误抛 CepApiError，网络与超时抛 CepUnavailableError——两者不可混。
 * @param {object} options 见上。
 * @returns {{request: Function}} 传输通道。
 */
export function createJsonTransport(options) {
  const settings = options === null || options === undefined ? {} : options
  const baseUrl = normalizeBaseUrl(settings.baseUrl)
  const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 30000
  const fetchImpl =
    typeof settings.fetchImpl === 'function'
      ? settings.fetchImpl
      : typeof globalThis.fetch === 'function'
        ? globalThis.fetch
        : null
  if (fetchImpl === null) {
    throw new TypeError('createJsonTransport 需要可用的 fetch：请传入 fetchImpl 或使用 Node 18 及以上版本')
  }
  /**
   * 发一次请求并把结果整理成 { status, headers, payload }。
   *
   * 错误分流：网络层失败与超时抛 CepUnavailableError；非成功状态且错误体可解析时抛
   * CepApiError（保留 code、retryable、allowContinue），不可解析时记 UNPARSEABLE_ERROR。
   * @param {string} method HTTP 方法。
   * @param {string} path 以斜杠开头的路径。
   * @param {object} [init] headers、body、acceptStatuses、camelize。
   * @returns {Promise<{status: number, headers: object, payload: unknown}>} 响应。
   */
  async function request(method, path, init) {
    const spec = init === null || init === undefined ? {} : init
    const url = baseUrl + path
    const headers = { accept: 'application/json' }
    if (spec.headers !== null && spec.headers !== undefined && typeof spec.headers === 'object') {
      for (const key of Object.keys(spec.headers)) {
        const value = spec.headers[key]
        if (value !== undefined && value !== null) headers[key] = value
      }
    }
    const requestInit = { method, headers }
    const signal = createTimeoutSignal(timeoutMs)
    if (signal !== undefined) {
      requestInit.signal = signal
    }
    if (spec.body !== undefined) {
      headers['content-type'] = 'application/json'
      requestInit.body = JSON.stringify(spec.body)
    }
    let response
    try {
      response = await fetchImpl(url, requestInit)
    } catch (cause) {
      throw new CepUnavailableError({
        url,
        reason: signal !== undefined && signal.aborted ? 'timeout' : 'network',
        cause
      })
    }
    let raw
    try {
      raw = await response.text()
    } catch (cause) {
      throw new CepUnavailableError({ url, reason: 'network', cause })
    }
    const status = typeof response.status === 'number' ? response.status : null
    const accepted = Array.isArray(spec.acceptStatuses) ? spec.acceptStatuses : []
    if (isOkResponse(response) || (status !== null && accepted.includes(status))) {
      // 304 与空体没有载荷，这是正常结果而不是契约破坏：条件请求的全部意义就是
      // 「没有新内容」，此时不该逼调用方去解析一个空体。
      if (status === 304 || raw.trim() === '') {
        return { status, headers: response.headers === undefined ? null : response.headers, payload: undefined }
      }
      const parsedOk = parseJson(raw)
      if (parsedOk === undefined || parsedOk === null || typeof parsedOk !== 'object') {
        throw new CepApiError({
          code: UNPARSEABLE_CODE,
          status,
          message:
            'CEP 返回成功状态但响应体不是 JSON 对象（HTTP ' +
            String(status) +
            '）：' +
            raw.slice(0, 200)
        })
      }
      return {
        status,
        headers: response.headers === undefined ? null : response.headers,
        // camelize 默认开启：绝大多数端点的顶层键是 snake_case，翻译后 JS 侧直接可读。
        // Profile 例外：它是一份要整份下发给运行时的配置产物，逐字保留原键名才能
        // 与 Spec 编译分支、缓存文件、审计记录逐字段对照，因此调用方传 false。
        payload: spec.camelize === false ? parsedOk : camelizeTopLevel(parsedOk)
      }
    }
    const parsed = parseJson(raw)
    const errorBody =
      parsed !== undefined && parsed !== null && typeof parsed === 'object' ? parsed.error : null
    if (
      errorBody !== null &&
      typeof errorBody === 'object' &&
      typeof errorBody.code === 'string' &&
      errorBody.code !== ''
    ) {
      throw new CepApiError({
        code: errorBody.code,
        message: errorBody.message,
        status,
        retryable: errorBody.retryable,
        allowContinue: errorBody.allow_continue,
        details: errorBody.details,
        requestId: errorBody.request_id
      })
    }
    throw new CepApiError({
      code: UNPARSEABLE_CODE,
      status,
      message:
        'CEP 返回了无法解析的错误体（HTTP ' +
        String(status) +
        '）：' +
        raw.slice(0, 200)
    })
  }
  return { request }
}

/**
 * 创建 CEP 业务客户端（healthz、上下文解析、工具代理调用）。
 *
 * 这一层只服务于两条用途：健康检查与 deprecated 的 /v1/tools/invoke 回落。主链路的
 * 取数已经直连 Provider，不再经过这里。
 *
 * 参数:
 * options.baseUrl: CEP 服务根地址（必填）。
 * options.principal: 主体引用（必填）。
 * options.scopes: 能力域清单。
 * options.timeoutMs: 单次请求超时。
 * options.fetchImpl: 注入的 fetch。
 *
 * 返回:
 * { healthz, resolveContext, invokeTool } 三个方法。
 * @param {object} options 见上。
 * @returns {object} CEP 业务客户端。
 */
export function createCepClient(options) {
  const settings = options && typeof options === 'object' ? options : {}
  const baseUrl = normalizeBaseUrl(settings.baseUrl)
  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal
      : null
  const scopes = Array.isArray(settings.scopes)
    ? settings.scopes.filter((scope) => typeof scope === 'string' && scope.trim() !== '')
    : []
  // 传输通道统一走 createJsonTransport：本文件里「不可达」与「业务错误」的分流
  // 只有一处实现，四个直连端点（Profile、凭证、Provider 直读、账本批量）共用它。
  const transport = createJsonTransport({
    baseUrl: settings.baseUrl,
    timeoutMs: Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 30000,
    fetchImpl: settings.fetchImpl
  })
  /**
   * 业务请求：拼好身份头、发出、把顶层键翻成 camelCase。
   * @param {string} method HTTP 方法。
   * @param {string} path 路径。
   * @param {unknown} body 请求体（GET 时为 null）。
   * @returns {Promise<unknown>} 响应正文。
   */
  async function request(method, path, body) {
    const headers = {}
    if (principal !== null) {
      headers['X-CEP-Principal'] = principal
    }
    if (scopes.length > 0) {
      headers['X-CEP-Scopes'] = scopes.join(',')
    }
    const result = await transport.request(method, path, { headers, body })
    return result.payload
  }
  return {
    async healthz() {
      const payload = await request('GET', '/healthz')
      return {
        status: payload.status,
        specsLoaded: payload.specsLoaded,
        profiles: Array.isArray(payload.profiles) ? payload.profiles : [],
        providers: Array.isArray(payload.providers) ? payload.providers : []
      }
    },
    async resolveContext(input) {
      const source = input && typeof input === 'object' ? input : {}
      const body = {}
      assignDefined(body, 'agent_id', source.agentId)
      assignDefined(body, 'task', source.task)
      assignDefined(body, 'session_id', source.sessionId)
      assignDefined(body, 'scene_hint', source.sceneHint)
      assignDefined(body, 'default_profile', source.defaultProfile)
      const payload = await request('POST', '/v1/context/resolve', body)
      return {
        bundle: payload.bundle,
        resolution: payload.resolution,
        decision: payload.decision,
        manifestId: payload.manifestId,
        bundleId: payload.bundleId
      }
    },
    async invokeTool(input) {
      const source = input && typeof input === 'object' ? input : {}
      const body = {}
      assignDefined(body, 'task', source.task)
      assignDefined(body, 'purpose', source.purpose)
      assignDefined(body, 'constraints', source.constraints)
      assignDefined(body, 'on_date', source.onDate)
      const payload = await request('POST', '/v1/tools/invoke', body)
      return {
        providerId: payload.providerId,
        purpose: payload.purpose,
        fragments: Array.isArray(payload.fragments) ? payload.fragments : [],
        filteredOut: typeof payload.filteredOut === 'number' ? payload.filteredOut : 0,
        latencyMs: typeof payload.latencyMs === 'number' ? payload.latencyMs : 0,
        warnings: Array.isArray(payload.warnings) ? payload.warnings : []
      }
    }
  }
}

/**
 * 仅当值不是 undefined 时写入目标对象。
 *
 * 为什么不用 Object.assign：它会把 undefined 也写进去，于是请求体里出现一个值为
 * undefined 的键，序列化后消失、但服务端看到的键集与调用方以为的不一致。
 * @param {object} target 目标对象。
 * @param {string} key 键名。
 * @param {unknown} value 值。
 * @returns {void}
 */
function assignDefined(target, key, value) {
  if (value !== undefined) {
    target[key] = value
  }
}
