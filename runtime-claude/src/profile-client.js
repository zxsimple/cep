/**
 * Profile 客户端（profile-client）：宿主侧薄适配，拉取与缓存由 SDK 做。
 *
 * 三件只有宿主才关心的事：
 *   1. 请求留痕：SDK 不发这条日志，而「挂载后不再回源」的验收要证据，所以给 fetch
 *      加一层记录并暴露 requestLog；
 *   2. 超时：SDK 不替宿主决定一次请求等多久，AbortController 就是宿主的裁决；它抛出
 *      的错误由 SDK 归类为不可达（走缓存回落），不会被误判成「CEP 说不」；
 *   3. 形状保持：使用方按 { profile, etag, fetchedAt, source, stale } 读结果，
 *      转换集中在这一处，调用方无需感知 SDK 的元信息挂载方式。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { join } from 'node:path'

import { isoWithOffset, resolveClaudeHome } from './paths.js'
import {
  CepApiError,
  CepUnavailableError,
  ProfileSchemaError,
  ProfileUnavailableError,
  fetchProfile as sdkFetchProfile,
  profileCachePath,
  validateProfile
} from './sdk.js'

export { CepApiError, CepUnavailableError, ProfileSchemaError, ProfileUnavailableError }

/** 本运行时认识的 Profile schema 版本。不认识就拒绝启动，不猜字段含义。 */
export const SUPPORTED_PROFILE_SCHEMA_VERSIONS = Object.freeze([1])

/** 磁盘缓存的外层结构标识（与 SDK 一致），供外部核对缓存文件来源。 */
export const PROFILE_CACHE_SCHEMA = 'cep-profile-cache/v1'

/**
 * 宿主额外要求的顶层字段（SDK 校验版本与对象形态）。
 *
 * 为什么这几项仍由宿主校验：它们是自持执行的前提——没有口径版本、摘要、预算就没有
 * 账本，没有轮次模板与失败策略就没有可执行的回合。其余字段的解释权在 SDK，宿主不
 * 重复校验，也不据字段名猜语义。
 */
const REQUIRED_TOP_LEVEL = Object.freeze([
  'spec_version', 'spec_hash', 'policy', 'turn_template', 'fail_closed'
])

/**
 * 校验 Profile 的版本与形态，不合法直接抛 ProfileSchemaError。
 *
 * 顺序：先让 SDK 认 schema_version，再认宿主必需的顶层字段。反过来时，一份未来版本的
 * Profile 会先报「缺字段」，运维会去补字段而不是去升级运行时——提示把人引错方向。
 * @param {unknown} profile 响应体。
 * @param {string} scene 请求的场景名。
 * @returns {object} 校验通过的 Profile（原样返回）。
 */
export function assertProfile(profile, scene) {
  validateProfile(profile, scene)

  const missing = REQUIRED_TOP_LEVEL.filter((key) => profile[key] === undefined || profile[key] === null)
  if (missing.length > 0) {
    throw new ProfileSchemaError(
      'Profile 缺少必需字段：' + missing.join('、') + '。' +
        '这几项是运行时自持执行的前提（口径版本、内容摘要、预算、轮次模板、失败策略），' +
        '缺一项就得回源问 CEP，本次改造的收益随之消失，因此拒绝启动。',
      { scene, missing }
    )
  }
  if (profile.profile_name !== scene) {
    throw new ProfileSchemaError(
      'Profile 的 profile_name（' + String(profile.profile_name) + '）与请求的场景（' +
        scene + '）不一致：说明缓存或路由串了号，继续用会把 A 场景的口径套到 B 场景上。',
      { scene, profile_name: profile.profile_name }
    )
  }
  const template = profile.turn_template
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    throw new ProfileSchemaError('Profile 的 turn_template 必须是对象（含 content）。', { scene })
  }
  const budget = profile.budget
  if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new ProfileSchemaError('Profile 的 budget 必须是对象（含 max_input 与 output_reserve）。', { scene })
  }
  if (!Number.isFinite(budget.max_input) || !Number.isFinite(budget.output_reserve)) {
    throw new ProfileSchemaError('Profile 的 budget.max_input 与 budget.output_reserve 必须是数字。', { scene })
  }
  if (budget.max_input <= budget.output_reserve) {
    throw new ProfileSchemaError(
      'Profile 的 budget.max_input（' + String(budget.max_input) + '）必须大于 output_reserve（' +
        String(budget.output_reserve) + '）：预留输出不能占用输入额度，否则账本里的预算自相矛盾。',
      { scene }
    )
  }
  return profile
}

/** 把 SDK 给出的获取时刻折算回宿主既有形态（+08:00 秒精度）；拿不到时返回 null。 */
function legacyFetchedAt(value) {
  if (typeof value !== 'string' || value === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? isoWithOffset(parsed) : null
}

/**
 * 创建 Profile 客户端。
 *
 * 参数:
 *   options.cepBaseUrl / principal: 必填；principal 写入 X-CEP-Principal。
 *   options.scopes: 能力域 scope 列表。
 *   options.cacheDir / claudeHome: 缓存目录（缺省 <home>/profiles）。
 *   options.timeoutMs: 单次请求超时，默认 15000。
 *   options.fetchImpl / now / logger: 测试注入与日志门面。
 * 返回: { fetchProfile, cachePathOf, cepBaseUrl, cacheDir, requestLog }。
 */
export function createProfileClient(options) {
  const settings = options === null || options === undefined ? {} : options

  const cepBaseUrl = typeof settings.cepBaseUrl === 'string' ? settings.cepBaseUrl.trim() : ''
  if (cepBaseUrl === '') {
    throw new TypeError('createProfileClient 需要非空的 cepBaseUrl，例如 http://127.0.0.1:8010')
  }
  const baseUrl = cepBaseUrl.replace(/\/+$/, '')
  const principal = typeof settings.principal === 'string' && settings.principal.trim() !== ''
    ? settings.principal.trim()
    : null
  if (principal === null) {
    throw new TypeError('createProfileClient 需要非空的 principal，例如 sub:u-cep-runtime@sf')
  }
  const scopes = Array.isArray(settings.scopes)
    ? settings.scopes.filter((scope) => typeof scope === 'string' && scope.trim() !== '').map((scope) => scope.trim())
    : []
  const cacheDir = typeof settings.cacheDir === 'string' && settings.cacheDir.trim() !== ''
    ? settings.cacheDir.trim()
    : join(resolveClaudeHome(settings.claudeHome), 'profiles')
  const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 15000
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const fetchImpl = typeof settings.fetchImpl === 'function' ? settings.fetchImpl : globalThis.fetch
  const logger = settings.logger === undefined || settings.logger === null
    ? {
        info: () => {},
        warn: (text) => {
          try {
            process.stderr.write('[cep-claude] 警告：' + String(text) + '\n')
          } catch {
            // 日志写不出去不影响主流程。
          }
        }
      }
    : settings.logger

  /**
   * 请求留痕：每条为 { at, method, path, status }。
   *
   * 为什么连请求都记：解耦自检要证明「挂载后不再回源」。这份日志是那条断言的唯一证据
   * 来源——只凭代码里「没有第二次调用」的自我声明，等于自证清白。
   */
  const requestLog = []

  /** 带留痕与超时的 fetch。超时按宿主裁决执行，抛出的错误交给 SDK 归类。 */
  async function loggingFetch(url, init) {
    const target = String(url)
    const entry = {
      at: now(),
      method: 'GET',
      path: target.startsWith(baseUrl) ? target.slice(baseUrl.length) : target,
      status: null
    }
    requestLog.push(entry)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(target, { ...(init === null || init === undefined ? {} : init), signal: controller.signal })
      entry.status = response === null || response === undefined ? 0 : response.status
      return response
    } catch (cause) {
      entry.status = 'unreachable'
      throw cause
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 拉取场景 Profile（含 ETag 条件请求与离线回落，判定全在 SDK）。
   *
   * 返回: { profile, etag, fetchedAt, source, stale }。source 取 network、revalidated
   * 或 offline_cache。
   * 异常: ProfileSchemaError（版本或形态不认识）、ProfileUnavailableError（不可达且无
   * 缓存）、CepApiError（CEP 明确拒绝，不回落缓存）。
   */
  async function fetchProfile(scene) {
    const name = typeof scene === 'string' ? scene.trim() : ''
    const profile = await sdkFetchProfile({
      cepBaseUrl: baseUrl,
      scene: name,
      principal,
      scopes,
      cacheDir,
      fetchImpl: loggingFetch,
      now,
      logger
    })
    assertProfile(profile, name)
    return {
      profile,
      etag: typeof profile.etag === 'string' && profile.etag !== '' ? profile.etag : null,
      fetchedAt: legacyFetchedAt(profile.fetchedAt),
      source: typeof profile.source === 'string' && profile.source !== '' ? profile.source : 'network',
      stale: profile.stale === true
    }
  }

  /** 某场景的磁盘缓存文件路径（布局由 SDK 决定）。 */
  function cachePathOf(scene) {
    return profileCachePath(cacheDir, scene)
  }

  return { fetchProfile, cachePathOf, cepBaseUrl: baseUrl, cacheDir, requestLog }
}
