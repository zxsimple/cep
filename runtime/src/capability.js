/**
 * 能力凭证（capability）：运行时直连 Provider 取数时用的短期票据。
 *
 * 【为什么需要它】
 * 改造前取数走 /v1/tools/invoke，也就是「让 CEP 替我调 Provider」：身份、
 * 场景、口径、授权全在 CEP 进程内完成，运行时只是转发者。改成直连
 * POST /v1/providers/{provider_id}/read 之后，Provider 侧需要自己判断
 * 「这次取数代表谁、在哪个场景里、能不能读这一路」，因此必须带一张凭证。
 *
 * 凭证的语义是三元组：主体 + 能力域 + 场景，缺一不可——
 *   只有主体与 scope 时，一个为客诉分析签发的凭证就能读时效分析的口径；
 *   只有场景时无法回答「取数代表谁」。
 *
 * 【两件必须做对的小事】
 *   1. 主动刷新：凭证过期后取数会 401，而 401 在重试语义上是「不可恢复」的。
 *      因此本模块在过期前 60 秒就换新票，把「过期」变成正常情况下不会发生的事。
 *      60 秒这个窗口要大于一次取数的耗时上界，否则「刚检查完还没用就过期」。
 *   2. 刷新失败时的降级：CEP 短暂抖动不该让一次分析断在半路。旧凭证只要还没
 *      真过期就继续用（并记 warn），真过期了就抛错并把排查方向写清楚——
 *      「检查 CEP 可达性」与「检查 scope 授权」是两类完全不同的问题。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createJsonTransport } from './cep-client.js'

/** 默认主动刷新窗口：过期前 60 秒换票。 */
export const DEFAULT_REFRESH_SKEW_MS = 60000

/** 默认申请的有效期（秒）。服务端上限 900，超出会被截断并如实回显。 */
export const DEFAULT_TOKEN_TTL_SECONDS = 900

/**
 * 拿不到可用凭证。
 *
 * 这是「取数通道不可用」，不是「取数结果为空」：前者必须让调用方看到失败，
 * 否则模型会把「没有凭证」误读成「这个指标没有数据」。
 */
export class CapabilityTokenError extends Error {
  /**
   * 参数:
   *   message: 中文说明。
   *   cause: 底层异常（CepUnavailableError 或 CepApiError）。
   */
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CapabilityTokenError'
    this.code = 'CAPABILITY_TOKEN_UNAVAILABLE'
    this.cause = cause
  }
}

/**
 * 归一化 scope 列表：去空白、去重、排序。
 *
 * 排序是缓存键的一部分：同一组 scope 以不同顺序传入必须命中同一条缓存，
 * 否则按工具注册顺序调用时会反复签票。
 * @param {unknown} scopes 原始 scope 列表。
 * @returns {string[]} 归一化结果。
 */
function normalizeScopes(scopes) {
  if (!Array.isArray(scopes)) return []
  const unique = []
  for (const item of scopes) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value === '' || unique.includes(value)) continue
    unique.push(value)
  }
  unique.sort()
  return unique
}

/**
 * 把异常压成一句可读原因。
 * @param {unknown} error 任意抛出物。
 * @returns {string} 描述。
 */
function describeError(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'object' && typeof error.name === 'string' && typeof error.message === 'string') {
    return error.name + '：' + error.message
  }
  return String(error)
}

/**
 * 创建凭证客户端。
 *
 * 参数:
 *   options.cepBaseUrl: CEP 服务根地址（必填，或改传 transport）。
 *   options.transport: 注入的传输通道（测试与复用）。
 *   options.principal: 凭证代表的主体引用（必填）。
 *   options.scopes: 调用方自身已授权的 scope；仅用于诊断提示，签发按 ensureToken 入参。
 *   options.timeoutMs: 单次请求超时，默认 10000。
 *   options.fetchImpl: 注入的 fetch。
 *   options.clock: 注入的时钟（返回毫秒），测试用它推进时间。
 *   options.logger: 日志门面。
 *   options.refreshSkewMs: 主动刷新窗口，默认 60000。
 *   options.ttlSeconds: 申请的有效期，默认 900。
 *
 * 返回:
 *   { ensureToken, peek, invalidate, size }。
 */
export function createCapabilityClient(options) {
  const settings = options === null || options === undefined ? {} : options
  const transport =
    settings.transport === undefined || settings.transport === null
      ? createJsonTransport({
          baseUrl: settings.cepBaseUrl,
          timeoutMs: settings.timeoutMs === undefined ? 10000 : settings.timeoutMs,
          fetchImpl: settings.fetchImpl
        })
      : settings.transport

  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal.trim()
      : null
  if (principal === null) {
    throw new TypeError('createCapabilityClient 需要非空的 principal，例如 sub:u-cep-runtime@sf')
  }

  // 调用方自身已授权的 scope，写入 X-CEP-Scopes。
  //
  // 【为什么这条请求头是必需的，不能只靠请求体】
  // 签发端点是「提权动作」：它既要读请求体里的 principal 与 scopes（要替谁签、
  // 签哪些域），又要读请求头里的身份来判断「签发方自己有没有这些域」——
  // 否则任何主体都能替自己签发任意能力域，平台级鉴权形同虚设。服务端实现里
  // 身份确实只从请求头取（请求体不接受身份字段），漏了它就直接 401 AUTH_INVALID。
  const grantedScopes = Array.isArray(settings.scopes)
    ? settings.scopes
        .filter((scope) => typeof scope === 'string')
        .map((scope) => scope.trim())
        .filter((scope) => scope !== '')
    : []

  const clock = typeof settings.clock === 'function' ? settings.clock : () => Date.now()
  const refreshSkewMs = Number.isFinite(settings.refreshSkewMs) && settings.refreshSkewMs >= 0
    ? settings.refreshSkewMs
    : DEFAULT_REFRESH_SKEW_MS
  const ttlSeconds = Number.isFinite(settings.ttlSeconds) && settings.ttlSeconds > 0
    ? settings.ttlSeconds
    : DEFAULT_TOKEN_TTL_SECONDS
  const logger = settings.logger === undefined || settings.logger === null
    ? {
        info: () => {},
        warn: (text) => {
          try {
            process.stderr.write('[cep-context] warn：' + String(text) + '\n')
          } catch {
            // 日志写不出去不影响主流程。
          }
        }
      }
    : settings.logger

  /** 凭证缓存：场景加 scope 组合到凭证条目。 */
  const cache = new Map()

  /**
   * 把缓存条目转成对外的返回值。
   * @param {object} entry 缓存条目。
   * @param {boolean} reused 是否来自缓存。
   * @param {boolean} degraded 是否属于「刷新失败但旧凭证仍可用」。
   * @returns {object} 对外结果。
   */
  function present(entry, reused, degraded) {
    return {
      token: entry.token,
      expiresAtMs: entry.expiresAtMs,
      expiresAtText: entry.expiresAtText,
      scopes: entry.scopes.slice(),
      scene: entry.scene,
      reused: reused === true,
      degraded: degraded === true
    }
  }

  /**
   * 缓存键：场景与 scope 组合。
   * @param {string} scene 场景名。
   * @param {string[]} scopes 已归一化的 scope。
   * @returns {string} 键。
   */
  function keyOf(scene, scopes) {
    return scene + '|' + scopes.join(',')
  }

  /**
   * 确保拿到一张可用凭证（必要时刷新）。
   *
   * 参数:
   *   scopes: 本次取数需要的能力域列表，通常取 Profile 里该工具的 authz.scope。
   *   scene: 凭证绑定的场景名，必须与 Profile 的场景一致。
   *
   * 返回:
   *   { token, expiresAtMs, expiresAtText, scopes, scene, reused, degraded }。
   *
   * 异常:
   *   CapabilityTokenError: 无法签发且没有仍可用的旧凭证。
   */
  async function ensureToken(scopes, scene) {
    const wanted = normalizeScopes(scopes)
    if (wanted.length === 0) {
      throw new CapabilityTokenError(
        '签发能力凭证需要至少一个 scope：零 scope 的凭证取不到任何数，' +
          '请在 Profile 的工具 authz.scope 或运行时配置的 scopes 里声明能力域。'
      )
    }
    const sceneName = typeof scene === 'string' && scene.trim() !== '' ? scene.trim() : null
    if (sceneName === null) {
      throw new CapabilityTokenError(
        '签发能力凭证需要场景名：凭证必须绑定场景，否则无法在 Provider 侧做数据级 ACL。'
      )
    }

    const key = keyOf(sceneName, wanted)
    const nowMs = clock()
    const cached = cache.get(key)
    if (cached !== undefined && nowMs < cached.expiresAtMs - refreshSkewMs) {
      return present(cached, true, false)
    }

    try {
      const headers = {}
      if (grantedScopes.length > 0) {
        headers['X-CEP-Principal'] = principal
        headers['X-CEP-Scopes'] = grantedScopes.join(',')
      }
      const response = await transport.request('POST', '/v1/capability-tokens', {
        headers,
        body: {
          principal,
          scopes: wanted,
          scene: sceneName,
          ttl_seconds: ttlSeconds
        }
      })
      const payload = response.payload === undefined ? {} : response.payload
      const token = typeof payload.token === 'string' ? payload.token : ''
      const expiresAtText = typeof payload.expiresAt === 'string' ? payload.expiresAt : ''
      if (token === '' || expiresAtText === '') {
        throw new CapabilityTokenError(
          'CEP 签发的凭证响应缺少 token 或 expires_at：没有过期时刻就无法安排刷新，' +
            '盲用一个不知道何时失效的凭证只会在取数时突然 401。'
        )
      }
      const expiresAtMs = Date.parse(expiresAtText)
      if (!Number.isFinite(expiresAtMs)) {
        throw new CapabilityTokenError(
          'CEP 签发的凭证 expires_at 不是可解析的 ISO 8601 时刻：' + expiresAtText
        )
      }
      const entry = {
        token,
        expiresAtMs,
        expiresAtText,
        scopes: Array.isArray(payload.scopes) && payload.scopes.length > 0 ? payload.scopes.slice() : wanted,
        scene: typeof payload.scene === 'string' && payload.scene !== '' ? payload.scene : sceneName,
        issuedAtMs: nowMs
      }
      cache.set(key, entry)
      logger.info(
        '已签发能力凭证：场景=' + sceneName +
          '，scope=' + wanted.join('、') +
          '，过期时刻=' + expiresAtText
      )
      return present(entry, false, false)
    } catch (error) {
      if (error instanceof CapabilityTokenError) throw error
      if (cached !== undefined && nowMs < cached.expiresAtMs) {
        const remainSeconds = Math.floor((cached.expiresAtMs - nowMs) / 1000)
        logger.warn(
          '凭证刷新失败，沿用仍有效的旧凭证（剩余 ' + String(remainSeconds) + ' 秒）：' + describeError(error)
        )
        return present(cached, true, true)
      }
      throw new CapabilityTokenError(
        '拿不到可用的能力凭证（场景=' + sceneName + '，scope=' + wanted.join('、') + '）：' +
          '请检查 CEP 服务是否可达（' + String(settings.cepBaseUrl === undefined ? '已注入传输通道' : settings.cepBaseUrl) + '），' +
          '以及本主体是否已获授权这些 scope。底层原因：' + describeError(error),
        error
      )
    }
  }

  return {
    ensureToken,
    /**
     * 只看缓存，不发请求（诊断与测试用）。
     * @param {string[]} scopes scope 列表。
     * @param {string} scene 场景名。
     * @returns {object|null} 缓存条目副本。
     */
    peek(scopes, scene) {
      const wanted = normalizeScopes(scopes)
      const entry = cache.get(keyOf(scene, wanted))
      return entry === undefined ? null : present(entry, true, false)
    },
    /**
     * 丢掉一张缓存凭证（例如取数返回 401 后强制换票）。
     * @param {string[]} scopes scope 列表。
     * @param {string} scene 场景名。
     * @returns {void}
     */
    invalidate(scopes, scene) {
      cache.delete(keyOf(scene, normalizeScopes(scopes)))
    },
    /** 缓存条数（诊断用）。 */
    size: () => cache.size
  }
}
