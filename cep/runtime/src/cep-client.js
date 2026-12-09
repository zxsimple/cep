/**
 * CEP 参考 Agent Runtime 的 CEP HTTP 客户端（cep-client）。
 *
 * 本模块是 Runtime 侧访问 CEP 服务的唯一网络出口：零依赖、纯 ESM、只依赖全局
 * fetch 与全局 AbortSignal。每条接口只做三件事——拼请求、校验错误体形态、把响应
 * 的顶层 snake_case 键翻译成 camelCase。任何业务判断都不在这里做：场景该不该
 * 澄清、结果该不该降级，都由 CEP 侧的 ErrorSpec 与 Bundle 决定。
 *
 * 【为什么必须把「不可达」与「业务错误」分成两个异常类型】
 * 这两类失败对 Runtime 的处置方式完全相反：
 *
 *   1. 业务错误（CepApiError）是 CEP 明确给出的一条结论。SCENE_AMBIGUOUS 要弹
 *      选择框，SPEC_VERSION_INVALID 要人去修配置，UPSTREAM_CONTENT_TAINTED 要求
 *      丢弃来源里的指令。这些必须原样向上暴露——一旦被吞掉或改写成「降级继续」，
 *      Agent 就会在没有场景、没有关键来源的情况下继续推理，产出一份看起来正常、
 *      实际不可审计的结论。这是 Fail Closed 红线。
 *
 *   2. 不可达（CepUnavailableError）是「这次没问出答案」。连接被拒、DNS 失败、
 *      超时都属于这一类，CEP 没有给出任何业务结论。对 Runtime 来说这是一个降级
 *      信号：可以按平台策略走无上下文兜底，并明确标注本次注入缺失。
 *
 * 因此两者的区分不是风格问题：若把不可达抛成 CepApiError，调用方会去查一个
 * 不存在的错误码；若把业务错误抛成 CepUnavailableError，调用方会重试、降级、
 * 然后带着错误的前提继续分析。两个方向都会污染审计链。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。本文件不使用反引号
 * 与模板字符串，避免在 JSON / YAML 里嵌入时产生转义歧义。
 */

/** 未分类或无法解析的错误体统一使用的码。 */
const UNPARSEABLE_CODE = 'UNPARSEABLE_ERROR'

/** 映射表里没有该错误码时返回的处置动作。 */
const ACTION_UNKNOWN = 'unknown'

/**
 * CEP 十二个统一错误码到处置动作的映射。
 *
 * 这张表是 D2 契约在 Runtime 侧的落点：调用方只需要看 code 就能决定下一步动作，
 * 不必解析中文 message。十二个码一个不多一个不少，与 cep.core.errors.CEPErrorCode
 * 严格对齐；新增错误码时两边必须同步，否则调用方会拿到 unknown 而去猜。
 *
 * 处置动作的语义边界（相邻两个码容易被混为一谈，这里写明）：
 *   - SCENE_AMBIGUOUS 与 SCENE_UNRESOLVED 都是 clarify_scene：前者要用户在多个
 *     并列候选里选一个，后者要用户补一个场景名，动作是同一个——回问用户；
 *   - SPEC_VERSION_INVALID 是 fix_config：问题在服务端的配置资产，重试无意义；
 *     而 RUNTIME_CONTRACT_MISMATCH 是 fix_runtime：问题在 Runtime 自己这一侧，
 *     该改 Runtime 而不是改配置；
 *   - CRITICAL_CONTEXT_MISSING 是 supply_source：缺的是一份关键来源，要人把
 *     来源补上来；BUDGET_EXCEEDED 是 adjust_budget：来源在，但装不进预算。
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
 * CEP 返回的业务错误。
 *
 * 这是「CEP 已经给出结论」的唯一形态：响应体是标准错误体（含 error 对象），
 * 或响应体形态不符合契约（UNPARSEABLE_ERROR）。字段名沿用 CEP 的语义，只把
 * allow_continue 与 request_id 转成 camelCase，便于在 JS 侧直接读取。
 *
 * 属性:
 *   code: CEP 错误码，例如 SCENE_AMBIGUOUS；错误体无法解析时为 UNPARSEABLE_ERROR。
 *   status: HTTP 状态码；由本地构造（不经网络）时为 null。
 *   retryable: 是否可在不改变外部条件的前提下重试，取自响应体，非布尔值一律视为 false。
 *   allowContinue: 是否允许继续分析；false 表示必须 Fail Closed。
 *   details: 结构化补充信息（候选场景、字段名、provider 等）。
 *   requestId: 请求追踪标识；服务端未带 X-Request-Id 时为 null。
 *   suggestedAction: 按 code 给出的处置动作，见 SUGGESTED_ACTIONS。
 */
export class CepApiError extends Error {
  /**
   * 参数:
   *   init: 字段集合。除 code 外都可省略，省略时按「无信息」处理而不是抛错——
   *         错误处理路径本身再抛错，会让调用方拿到一个既不是业务错误也不是网络
   *         错误的第三种失败。
   */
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

  /**
   * 按错误码返回处置动作。
   *
   * 用 Object.hasOwn 而不是直接取值：code 来自服务端响应，若恰好是 constructor、
   * toString 这类原型链上的名字，直接取值会拿到一个函数而不是字符串。
   */
  get suggestedAction() {
    return Object.hasOwn(SUGGESTED_ACTIONS, this.code) ? SUGGESTED_ACTIONS[this.code] : ACTION_UNKNOWN
  }
}

/**
 * 逐层寻找底层异常里的诊断码（例如 ECONNREFUSED、ENOTFOUND）。
 *
 * 为什么要往下钻一层：Node 的 fetch 把真实的网络错误包成 TypeError('fetch failed')，
 * 真正的原因在 cause 链的更深处。若只记录最外层的 message，日志里就只剩
 * 「fetch failed」——它无法区分「端口没开」「DNS 解析不了」「证书不认」，
 * 而这三者的处置完全不同。只认字符串码：DOMException 的 code 是数字，混进来
 * 只会让日志多一个无意义的数字。
 *
 * 深度上限 4 是为了防御环形 cause 链（异常对象允许自引用）。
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

/** 把底层异常压成一段可读说明，供 CepUnavailableError 的 message 使用。 */
function describeCause(cause) {
  if (!(cause instanceof Error)) {
    return ''
  }

  const text = typeof cause.message === 'string' && cause.message !== '' ? cause.message : cause.name
  const code = findErrorCode(cause)
  return code === null ? '：' + text : '：' + text + ' [' + code + ']'
}

/**
 * CEP 不可达（连接失败或超时）。
 *
 * 与 CepApiError 的区别是语义上的，不只是类型上的：本异常意味着「这次没有拿到
 * 任何业务结论」，因此可以安全地降级；而 CepApiError 意味着「结论就是不行」，
 * 必须向上暴露。
 *
 * 属性:
 *   reason: network 表示连接失败、DNS 失败或响应体读取中断；timeout 表示超时。
 *   url: 本次请求的目标地址，便于日志定位。
 *   cause: 底层异常（例如 ECONNREFUSED 的 Error 或超时的 DOMException），
 *          保留它才能在不复现的情况下判断到底是拒绝连接还是超时。
 */
export class CepUnavailableError extends Error {
  /**
   * 参数:
   *   init.url: 请求地址。
   *   init.reason: network 或 timeout；其它取值按 network 处理。
   *   init.cause: 底层异常，原样保留。
   */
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
 * 只动第一层：bundle、decision 这类嵌套对象是 CEP 的产物结构，递归改名会让
 * 「原样透传」的承诺失效——审计要能看到 CEP 到底发了什么字段。数组与标量原样返回。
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

/** 单个键的 snake_case 到 camelCase 转换；没有下划线时原样返回。 */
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

/** 解析响应文本；空体或非法 JSON 返回 undefined，与「值为 null」区分开。 */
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

/** 校验 baseUrl 并去掉尾斜杠，避免拼出双斜杠路径。 */
function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('createCepClient 需要非空的 baseUrl，例如 http://127.0.0.1:8080')
  }
  return value.trim().replace(/\/+$/, '')
}

/**
 * 生成超时信号。
 *
 * timeoutMs 非正数或非有限值时返回 undefined，表示不限时（调用方自己负责，
 * 例如在测试里用假 fetch 直接 rejected）。AbortSignal.timeout 不存在时同样
 * 退化为不限时，而不是抛错——缺一个可选能力不该让整个客户端装不起来。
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

/** 判断响应是否成功；假 Response 可能只给状态码，因此两条路都认。 */
function isOkResponse(response) {
  if (response.ok === true) {
    return true
  }
  return typeof response.status === 'number' && response.status >= 200 && response.status < 300
}

/**
 * 创建 CEP 的 JSON 传输通道（零业务语义，只有收发与错误分流）。
 *
 * 【为什么把它单独抽出来】
 * 改造后运行时多了三条直连通道：GET /v1/profiles/{scene}（取配置）、
 * POST /v1/capability-tokens（取凭证）、POST /v1/providers/{id}/read（取数）、
 * POST /v1/manifests/batch（回传账本）。它们都必须遵守同一套「不可达」与
 * 「业务错误」的分流约定，也必须共用同一套超时与报文解析。若各写一份，
 * 迟早出现「某条通道把 403 当成网络故障重试三次」这种口径分裂。
 *
 * 参数:
 *   options.baseUrl: 服务根地址；尾斜杠会被去掉。
 *   options.timeoutMs: 单次请求超时毫秒数，默认 30000；非正数表示不限时。
 *   options.fetchImpl: 注入的 fetch 实现，默认用全局 fetch。
 *
 * 返回:
 *   { request }，request(method, path, { body, headers, acceptStatuses }) 返回
 *   { status, headers, payload }；payload 已做顶层 camelCase 翻译，304 时为 undefined。
 *
 * 异常:
 *   CepUnavailableError: 连不上、超时、响应体读取中断。
 *   CepApiError: 非 2xx 且不在 acceptStatuses 里，或响应体形态不符合契约。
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
   * 发一次请求并分流失败。
   *
   * 三段式：连接段只把「连不上」映射为 CepUnavailableError；读体段把「读到一半
   * 断开」同样算不可达；判定段才区分业务错误与契约破坏。业务错误在 HTTP 层仍然
   * 是一次成功往返，因此绝不能被连接段的 catch 吞成不可达。
   *
   * 参数:
   *   method: HTTP 方法。
   *   path: 以斜杠开头的路径。
   *   init.body: 请求体；undefined 表示不带体。
   *   init.headers: 额外请求头（合并进默认的 accept）。
   *   init.acceptStatuses: 额外视为成功的状态码（例如条件请求的 304）。
   *
   * 返回:
   *   { status, headers, payload }。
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
 * 创建 CEP 客户端。
 *
 * 【本模块的定位：保留但弱化】
 * 改造后运行时的主通道是 Profile（配置）、capability token（凭证）与
 * Provider 直读（取数），本客户端的 resolveContext 不再出现在任何热路径上，
 * 仅作为 cepToolProxy 配置项的回落通道存在（默认关闭，见 index.js 的
 * cepToolProxy）。保留它是为了让既有部署可以逐个开关迁移，而不是一次性切换。
 *
 * 参数:
 *   options.baseUrl: CEP 服务根地址，例如 http://127.0.0.1:8080；尾斜杠会被去掉。
 *   options.principal: 主体引用（形如 sub:u-chenxf@sf），写入 X-CEP-Principal。
 *       为空或空串时**不发**该请求头——发一个空串等于宣称「主体是空」，服务端
 *       会把它当成已鉴权主体继续处理，比缺头更危险。
 *   options.scopes: 能力域 scope 列表，非空时以逗号分隔写入 X-CEP-Scopes。
 *   options.timeoutMs: 单次请求超时毫秒数，默认 30000；非正数表示不限时。
 *   options.fetchImpl: 注入的 fetch 实现，默认用全局 fetch；测试靠它隔离网络。
 *
 * 返回:
 *   { healthz, resolveContext, invokeTool } 三个方法。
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
   * 三个业务方法的统一入口：补身份请求头，再把载荷交回去。
   *
   * 参数:
   *   method: HTTP 方法。
   *   path: 以斜杠开头的路径。
   *   body: 请求体；undefined 表示不带体（GET 与无体 POST 都不发 content-type）。
   * 返回:
   *   已做顶层 camelCase 翻译的响应对象。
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
    /**
     * 健康检查：GET /healthz。
     *
     * 返回装配结果的只读快照。specsLoaded 为 0 或 providers 为空说明装配成功但
     * 资产为空，属于配置错误，调用方应据此告警而不是当作正常。
     */
    async healthz() {
      const payload = await request('GET', '/healthz')
      return {
        status: payload.status,
        specsLoaded: payload.specsLoaded,
        profiles: Array.isArray(payload.profiles) ? payload.profiles : [],
        providers: Array.isArray(payload.providers) ? payload.providers : []
      }
    },

    /**
     * 解析并组装上下文：POST /v1/context/resolve。
     *
     * 参数:
     *   input.agentId: 发起请求的 Agent 标识。
     *   input.task: 用户任务原文，场景解析与度量匹配都读它。
     *   input.sessionId: 会话标识。
     *   input.sceneHint: 用户显式选择的场景名；undefined 表示交给解析链推断。
     *   input.defaultProfile: Agent 配置的默认场景；undefined 表示未配置。
     * 返回:
     *   { bundle, resolution, decision, manifestId, bundleId }。
     *
     * 必填字段不在客户端校验：缺字段时服务端返回 422 INVALID_REQUEST，那才是
     * 接口契约的单一事实来源。客户端提前抛 TypeError 会造出第二套口径。
     */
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

    /**
     * 按用途调用只读工具取数：POST /v1/tools/invoke。
     *
     * 参数:
     *   input.task: 当前任务原文。
     *   input.purpose: 工具用途，例如 metric_definitions。
     *   input.constraints: 口径约束，原样下发给 Provider。
     *   input.onDate: 口径生效基准日，格式 YYYY-MM-DD；undefined 时不发该键，
     *       保持服务端的默认语义（空字符串不是「不指定」，会被当作非法日期）。
     * 返回:
     *   { providerId, purpose, fragments, filteredOut, latencyMs, warnings }。
     */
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

/** 只在值不是 undefined 时写入，保证可选字段不出现在请求体里。 */
function assignDefined(target, key, value) {
  if (value !== undefined) {
    target[key] = value
  }
}
