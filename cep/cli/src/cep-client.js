/**
 * cepctl 的 CEP HTTP 客户端（cli/src/cep-client.js）。
 *
 * 本模块是 CLI 侧访问 CEP 服务的唯一网络出口：零依赖、纯 ESM、只用全局 fetch
 * 与全局 AbortSignal。它参照 runtime/src/cep-client.js 复制而来，保持同一套错误
 * 分类与同一套请求通道，但有两处刻意的差异，写在这里以免被当成抄漏：
 *
 *   1. 不做顶层 camelCase 翻译。CLI 的 --json 输出要能被 jq 直接按契约键名读，
 *      jq 里写 .manifest_id 比写 .manifestId 更贴近 openapi.json 与 08 文档；
 *      若这里翻译一次，脚本作者就得在两套键名之间反复换算。
 *   2. 多了 listManifests 与 getManifest 两个方法。Runtime 不需要读账本，而 CLI
 *      的日常工作是巡检与取证，账本是它的一等对象。
 *
 * 【为什么必须把「不可达」与「业务错误」分成两个异常类型】
 * CLI 要把两者映射成不同的退出码（4 与 3），让 shell 脚本能分流：
 *
 *   1. 业务错误（CepApiError）是 CEP 明确给出的一条结论。SCENE_AMBIGUOUS 要人去
 *      选场景，SPEC_VERSION_INVALID 要人去修配置，CRITICAL_CONTEXT_MISSING 要人
 *      去补来源。这些必须原样暴露，退出码 3 表示「服务在，结论是不行」。
 *
 *   2. 不可达（CepUnavailableError）是「这次没问出答案」。连接被拒、DNS 失败、
 *      超时都属于这一类。退出码 4 表示「先去看服务起没起」，与配置无关。
 *
 * 若把两者混成一种异常，脚本要么在服务没起时去翻配置，要么在鉴权失败时反复重试。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。本文件不使用反引号
 * 与模板字符串，避免在 JSON、YAML、shell 里嵌入时产生转义歧义。
 */

/** 未分类或无法解析的错误体统一使用的码。 */
const UNPARSEABLE_CODE = 'UNPARSEABLE_ERROR'

/** 映射表里没有该错误码时返回的处置动作。 */
const ACTION_UNKNOWN = 'unknown'

/**
 * CEP 十二个统一错误码到处置动作的映射。
 *
 * 这张表是 D2 契约在 CLI 侧的落点：调用方只看 code 就能决定下一步动作，不必解析
 * 中文 message。十二个码一个不多一个不少，与 cep.core.errors.CEPErrorCode 严格
 * 对齐；新增错误码时两边必须同步，否则 CLI 会拿到 unknown 而去猜。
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
 * 或响应体形态不符合契约（UNPARSEABLE_ERROR）。字段名沿用 CEP 的语义，便于与
 * 错误体逐字对照；CLI 打印错误时不再另起别名。
 *
 * 属性:
 *   code: CEP 错误码，例如 SCENE_AMBIGUOUS；错误体无法解析时为 UNPARSEABLE_ERROR。
 *   status: HTTP 状态码；由本地构造（不经网络）时为 null。
 *   retryable: 是否可在不改变外部条件的前提下重试，非布尔值一律视为 false。
 *   allowContinue: 是否允许继续分析；false 表示必须 Fail Closed。
 *   details: 结构化补充信息（候选场景、字段名、provider 等）。
 *   requestId: 请求追踪标识；服务端未带 X-Request-Id 时为 null。
 *   suggestedAction: 按 code 给出的处置动作，见 SUGGESTED_ACTIONS。
 */
export class CepApiError extends Error {
  /**
   * 参数:
   *   init: 字段集合。除 code 外都可省略，省略时按「无信息」处理而不是抛错——
   *         错误处理路径本身再抛错，会让调用方拿到第三种失败。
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
    return Object.hasOwn(SUGGESTED_ACTIONS, this.code)
      ? SUGGESTED_ACTIONS[this.code]
      : ACTION_UNKNOWN
  }
}

/**
 * 逐层寻找底层异常里的诊断码（例如 ECONNREFUSED、ENOTFOUND）。
 *
 * 为什么要往下钻一层：Node 的 fetch 把真实的网络错误包成 TypeError('fetch failed')，
 * 真正的原因在 cause 链的更深处。只记最外层 message，日志里就只剩「fetch failed」，
 * 无法区分「端口没开」「DNS 解析不了」「证书不认」——而这三者的处置完全不同。
 * 只认字符串码：DOMException 的 code 是数字，混进来只会让日志多一个无意义的数字。
 * 深度上限 4 是为了防御环形 cause 链。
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

  const text =
    typeof cause.message === 'string' && cause.message !== '' ? cause.message : cause.name
  const code = findErrorCode(cause)
  return code === null ? '：' + text : '：' + text + ' [' + code + ']'
}

/**
 * CEP 不可达（连接失败或超时）。
 *
 * 与 CepApiError 的区别是语义上的，不只是类型上的：本异常意味着「这次没有拿到
 * 任何业务结论」。CLI 据此返回退出码 4，提示先确认服务是否已启动。
 *
 * 属性:
 *   reason: network 表示连接失败、DNS 失败或响应体读取中断；timeout 表示超时。
 *   url: 本次请求的目标地址，便于日志定位。
 *   cause: 底层异常（例如 ECONNREFUSED 的 Error 或超时的 DOMException）。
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
    throw new TypeError('createCepClient 需要非空的 baseUrl，例如 http://127.0.0.1:8010')
  }
  return value.trim().replace(/\/+$/, '')
}

/**
 * 生成超时信号。
 *
 * timeoutMs 非正数或非有限值时返回 undefined，表示不限时。AbortSignal.timeout
 * 不存在时同样退化为不限时，而不是抛错——缺一个可选能力不该让整个客户端装不起来。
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
 * 创建 CEP 客户端。
 *
 * 参数:
 *   options.baseUrl: CEP 服务根地址，例如 http://127.0.0.1:8010；尾斜杠会被去掉。
 *   options.principal: 主体引用（形如 sub:u-cli@sf），写入 X-CEP-Principal。
 *       为空或空串时**不发**该请求头——发一个空串等于宣称「主体是空」，服务端
 *       会把它当成已鉴权主体继续处理，比缺头更危险。
 *   options.scopes: 能力域 scope 列表，非空时以逗号分隔写入 X-CEP-Scopes。
 *   options.timeoutMs: 单次请求超时毫秒数，默认 15000；非正数表示不限时。
 *   options.fetchImpl: 注入的 fetch 实现，默认用全局 fetch。
 *
 * 返回:
 *   { healthz, resolveContext, invokeTool, listManifests, getManifest } 五个方法。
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

  const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 15000

  const fetchImpl =
    typeof settings.fetchImpl === 'function'
      ? settings.fetchImpl
      : typeof globalThis.fetch === 'function'
        ? globalThis.fetch
        : null
  if (fetchImpl === null) {
    throw new TypeError('createCepClient 需要可用的 fetch：请使用 Node 18 及以上版本')
  }

  /**
   * 统一请求通道：拼 URL、写头、超时、解析、错误映射。
   *
   * 所有业务方法都必须走这里，保证「不可达」与「业务错误」的分流只有一处实现。
   * 参数:
   *   method: HTTP 方法。
   *   path: 以斜杠开头的路径（可自带查询串）。
   *   body: 请求体；undefined 表示不带体（GET 与无体 POST 都不发 content-type）。
   * 返回:
   *   未做任何键名翻译的响应对象，键名就是 openapi.json 里的契约键名。
   */
  async function request(method, path, body) {
    const url = baseUrl + path
    const headers = { accept: 'application/json' }

    if (principal !== null) {
      headers['X-CEP-Principal'] = principal
    }
    if (scopes.length > 0) {
      headers['X-CEP-Scopes'] = scopes.join(',')
    }

    const init = { method, headers }
    const signal = createTimeoutSignal(timeoutMs)
    if (signal !== undefined) {
      init.signal = signal
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    // 第一段：只有「连不上」会走到这里。业务错误在 HTTP 层仍然是成功的一次往返，
    // 因此绝不能被这个 catch 吞成 CepUnavailableError。
    let response
    try {
      response = await fetchImpl(url, init)
    } catch (cause) {
      throw new CepUnavailableError({
        url,
        reason: signal !== undefined && signal.aborted ? 'timeout' : 'network',
        cause
      })
    }

    // 第二段：响应体读到一半断开同样是不可达——这次没有拿到完整结论。
    let raw
    try {
      raw = await response.text()
    } catch (cause) {
      throw new CepUnavailableError({ url, reason: 'network', cause })
    }

    const parsed = parseJson(raw)

    if (isOkResponse(response)) {
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
        // 成功状态码却不是 JSON 对象：这是契约被破坏，不是网络问题。
        throw new CepApiError({
          code: UNPARSEABLE_CODE,
          status: typeof response.status === 'number' ? response.status : null,
          message:
            'CEP 返回成功状态但响应体不是 JSON 对象（HTTP ' +
            String(response.status) +
            '）：' +
            raw.slice(0, 200)
        })
      }
      return parsed
    }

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
        status: typeof response.status === 'number' ? response.status : null,
        retryable: errorBody.retryable,
        allowContinue: errorBody.allow_continue,
        details: errorBody.details,
        requestId: errorBody.request_id
      })
    }

    throw new CepApiError({
      code: UNPARSEABLE_CODE,
      status: typeof response.status === 'number' ? response.status : null,
      message:
        'CEP 返回了无法解析的错误体（HTTP ' +
        String(response.status) +
        '）：' +
        raw.slice(0, 200)
    })
  }

  return {
    /** 本次使用的服务地址，供 CLI 在头部打印，避免打错端口时看不出连的是谁。 */
    baseUrl,

    /**
     * 健康检查：GET /healthz。
     *
     * 返回装配结果的只读快照。specs_loaded 为 0 或 providers 为空说明装配成功但
     * 资产为空，属于配置问题，CLI 会据此给出告警而不是当作正常。
     */
    async healthz() {
      return request('GET', '/healthz')
    },

    /**
     * 解析并组装上下文：POST /v1/context/resolve。
     *
     * 参数:
     *   input.agent_id: 发起请求的 Agent 标识。
     *   input.task: 用户任务原文，场景解析与度量匹配都读它。
     *   input.session_id: 会话标识。
     *   input.scene_hint: 用户显式选择的场景名；undefined 表示交给解析链推断。
     *   input.default_profile: Agent 配置的默认场景；undefined 表示未配置。
     * 返回:
     *   { bundle, resolution, decision, manifest_id, bundle_id }。
     *
     * 必填字段不在客户端校验：缺字段时服务端返回 422，那才是接口契约的单一事实
     * 来源。客户端提前抛错会造出第二套口径。
     */
    async resolveContext(input) {
      const source = input && typeof input === 'object' ? input : {}
      const body = {}
      assignDefined(body, 'agent_id', source.agent_id)
      assignDefined(body, 'task', source.task)
      assignDefined(body, 'session_id', source.session_id)
      assignDefined(body, 'scene_hint', source.scene_hint)
      assignDefined(body, 'default_profile', source.default_profile)
      return request('POST', '/v1/context/resolve', body)
    },

    /**
     * 按用途调用只读工具取数：POST /v1/tools/invoke。
     *
     * 参数:
     *   input.task: 当前任务原文。
     *   input.purpose: 工具用途，例如 metric_definitions。
     *   input.constraints: 口径约束，原样下发给 Provider。
     *   input.on_date: 口径生效基准日，格式 YYYY-MM-DD；undefined 时不发该键，
     *       保持服务端默认语义（空字符串不是「不指定」，会被当作非法日期）。
     * 返回:
     *   { provider_id, purpose, fragments, filtered_out, latency_ms, warnings }。
     */
    async invokeTool(input) {
      const source = input && typeof input === 'object' ? input : {}
      const body = {}
      assignDefined(body, 'task', source.task)
      assignDefined(body, 'purpose', source.purpose)
      assignDefined(body, 'constraints', source.constraints)
      assignDefined(body, 'on_date', source.on_date)
      return request('POST', '/v1/tools/invoke', body)
    },

    /**
     * 检索账本：GET /v1/manifests。
     *
     * 参数:
     *   input.limit: 返回条数上限，服务端限定 1 到 200。
     *   input.profile: 按场景名过滤；undefined 表示不限。
     *   input.outcome: 按结果过滤（success、degraded、blocked）；undefined 表示不限。
     * 返回:
     *   { items, total }。
     */
    async listManifests(input) {
      const source = input && typeof input === 'object' ? input : {}
      const pairs = []
      appendQuery(pairs, 'limit', source.limit)
      appendQuery(pairs, 'profile', source.profile)
      appendQuery(pairs, 'outcome', source.outcome)
      const query = pairs.length === 0 ? '' : '?' + pairs.join('&')
      return request('GET', '/v1/manifests' + query)
    },

    /**
     * 读取单条账本记录：GET /v1/manifests/{manifest_id}。
     *
     * 参数:
     *   manifestId: 账本标识。
     * 返回:
     *   记录的完整字段（含 runtime_usage 与 latency_ms）。
     */
    async getManifest(manifestId) {
      const id = typeof manifestId === 'string' ? manifestId.trim() : ''
      if (id === '') {
        throw new TypeError('getManifest 需要非空的 manifest_id')
      }
      return request('GET', '/v1/manifests/' + encodeURIComponent(id))
    }
  }
}

/** 只在值不是 undefined 时写入，保证可选字段不出现在请求体里。 */
function assignDefined(target, key, value) {
  if (value !== undefined) {
    target[key] = value
  }
}

/** 只在值不是 undefined 且非空串时写入查询串，避免发出空参数。 */
function appendQuery(pairs, key, value) {
  if (value === undefined || value === null) {
    return
  }
  const text = String(value).trim()
  if (text === '') {
    return
  }
  pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(text))
}
