/**
 * 能力凭证（capability）：运行时直连 Provider 取数时用的短期票据。
 *
 * 【为什么需要它】
 * 改造前取数走 /v1/tools/invoke，也就是「让 CEP 替我调 Provider」：身份、场景、口径、
 * 授权全在 CEP 进程内完成，运行时只是转发者。改成直连之后，运行时必须自己证明「我有权
 * 取这一类数据」，凭证就是那张证明。
 *
 * 【为什么凭证只在 http 通道生效】
 * mcp 与 cli 两条路根本不经过 CEP：运行时直接拉起 Provider 自己的接入程序，数据级 ACL
 * 由 Provider 自己判。在这种情况下附带 CEP 的 token 不但无意义，还会让 Provider 误以为
 * 鉴权发生在 CEP 侧从而放松自己的检查——那才是真正的安全缺口。
 *
 * 【刷新口径】
 * 过期前 60 秒主动换票。换票失败时，只要旧票据还没真过期就继续用并打告警（记为 degraded），
 * 真过期了才抛错：把一次 CEP 抖动升级成「不能取数」，会让一次短暂故障变成整场分析失败。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createJsonTransport } from './cep-client.js'

/** 默认主动刷新窗口：过期前 60 秒换票。 */
export const DEFAULT_REFRESH_SKEW_MS = 60000

/** 默认申请的有效期（秒）；服务端上限 900，超出会被截断并如实回显。 */
export const DEFAULT_TOKEN_TTL_SECONDS = 900

/**
 * 既拿不到新票据、旧票据也已过期。
 *
 * 单独一个类型：调用方要能把它与「Provider 拒绝了这次请求」区分开——前者要人去看 CEP
 * 可达性与 scope 授权，后者是数据侧的业务拒绝。
 */
export class CapabilityTokenError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CapabilityTokenError'
    this.code = 'CAPABILITY_TOKEN_UNAVAILABLE'
    this.cause = cause
  }
}

/**
 * 归一化 scope 清单：去空、去重、排序。
 *
 * 排序是为了让缓存键稳定：同一组 scope 换个书写顺序不该被当成两张不同的票据。
 * @param {unknown} scopes 原始 scope 数组。
 * @returns {string[]} 归一化后的清单。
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
 * 把任意抛出物渲染成一句话，用于告警与错误信息。
 * @param {unknown} error 任意抛出物。
 * @returns {string} 可读描述。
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
 * options.cepBaseUrl / options.transport: CEP 地址或注入的传输通道。
 * options.principal: 主体引用，写入 X-CEP-Principal（必填）。
 * options.scopes: 调用方自身的能力域，签发时随请求头上送。
 * options.ttlSeconds: 申请的有效期（秒），服务端会按上限截断并如实回显。
 * options.clock: 注入时钟（毫秒），测试用它推进「快过期」的场景。
 * options.timeoutMs: 单次请求超时，默认 10000。
 * options.fetchImpl: 注入的 fetch。
 * options.logger: 日志门面。
 *
 * 返回:
 * { ensureToken }：按「场景加 scope 集合」缓存，命中且未进入刷新窗口时复用。
 * @param {object} options 见上。
 * @returns {{ensureToken: Function}} 凭证客户端。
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
  /** 票据缓存：键是场景加 scope 集合，值是票据与过期时刻。 */
  const cache = new Map()
  /**
   * 把内部缓存条目整理成调用方要的形状（含剩余有效期文本）。
   * @param {object} entry 缓存条目。
   * @param {boolean} reused 是否复用了已有票据。
   * @param {boolean} degraded 是否用的是一张未能刷新的旧票据。
   * @returns {object} 票据视图。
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
   * 缓存键：场景加 scope 集合。票据按场景绑定，换场景必须换票。
   * @param {string} scene 场景名。
   * @param {string[]} scopes 归一化后的 scope 清单。
   * @returns {string} 缓存键。
   */
  function keyOf(scene, scopes) {
    return scene + '|' + scopes.join(',')
  }
  /**
   * 取一张可用票据：命中窗口内复用，过期前 60 秒换票，换票失败按旧票据降级。
   *
   * 异常:
   * CapabilityTokenError: 旧票据也已过期且新票据没签下来。
   * @param {string[]} scopes 本次取数需要的 scope 清单。
   * @param {string} scene 场景名。
   * @returns {Promise<object>} { token, expiresAtText, reused, degraded }。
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
    peek(scopes, scene) {
      const wanted = normalizeScopes(scopes)
      const entry = cache.get(keyOf(scene, wanted))
      return entry === undefined ? null : present(entry, true, false)
    },
    invalidate(scopes, scene) {
      cache.delete(keyOf(scene, normalizeScopes(scopes)))
    },
    /** 票据缓存条数，供测试与诊断用。 */
    size: () => cache.size
  }
}
