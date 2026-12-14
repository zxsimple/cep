/**
 * Profile 门面（profile）：把「拉取、校验、缓存、新鲜度」四件事收在一处。
 *
 * 【它现在还剩什么】
 * 网络、ETag 条件请求、304 复用、离线回落、磁盘缓存格式，全部由 SDK 的 fetchProfile
 * 负责。留在本文件的是三件 SDK 不该管的事：
 * 1. 本运行时对 Profile 的形态要求（缺字段、位置对不上都拒绝启动）。SDK 服务两种宿主，
 * 不能替某一侧决定哪几个字段是硬性前提。
 * 2. 文案。「CEP 不可达，已用本地缓存 Profile 启动」与「已超出 Profile 声明的有效期 N 秒」
 * 是排障手册与既有用例认的句子，SDK 的通用文案替代不了。
 * 3. 新鲜度判定（stalenessOf）：把「这份缓存还能不能当本轮口径」拆成三态——过期、新鲜、
 * 无法判定。第三态不能合并进任何一侧：当成新鲜是乐观假设，当成过期是误报。
 *
 * 【为什么错误类型要在这一层转换】
 * SDK 的 CepApiError 与本仓库 cep-client.js 的 CepApiError 是两个类，instanceof 互相不
 * 成立。挂载期靠 instanceof 决定「按 failOpen 降级」还是「拒绝启动」，于是 403 会被当成
 * 网络抖动放过去——本该阻断的请求静默降级，模型继续用错口径作答。因此这里把 SDK 的错误
 * 翻成本地类，并按形态（status / code）而不是原型链判定。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { CepApiError } from './cep-client.js'
import { CODE_ROOT } from './roots.js'
import {
  SdkCepApiError,
  SdkCepUnavailableError,
  SdkProfileSchemaError,
  SdkProfileUnavailableError,
  fetchProfile as sdkFetchProfile,
  profileCachePath,
  readCachedProfile
} from './sdk.js'

/** 本运行时认识的 Profile schema 版本；不认识就拒绝启动，不猜字段含义。 */
export const SUPPORTED_PROFILE_SCHEMA_VERSIONS = Object.freeze([1])

/** 磁盘缓存的外层结构标识，与 SDK 的缓存格式一致（旧格式按无缓存处理）。 */
export const PROFILE_CACHE_SCHEMA = 'cep-profile-cache/v1'

const REQUIRED_PROFILE_FIELDS = Object.freeze([
  'profile_name',
  'spec_version',
  'spec_hash',
  'tools',
  'budget',
  'policy',
  'turn_template',
  'fail_closed'
])

/**
 * Profile 的形态或版本不符合本运行时的约定：拒绝启动，不降级。
 *
 * 拿到了产物但读不懂，说明两侧版本对不上；继续跑只会用错误的字段含义解释当前配置。
 */
export class ProfileSchemaError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'ProfileSchemaError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/**
 * 既拿不到 Profile，也没有可用的本地缓存：可以按 failOpen 整体降级。
 *
 * 与 ProfileSchemaError 的区别：「没拿到」不是「读不懂」，前者可以降级，后者不行。
 */
export class ProfileUnavailableError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ProfileUnavailableError'
    this.cause = cause
  }
}

/**
 * 推导隔离 home 目录（Profile 缓存与本地账本的根）。
 *
 * 优先级：显式配置 → CEP_HOME → 从本文件位置推到代码根下的 .cep-runtime。
 *
 * 为什么不认 DSH_HOME：宿主的 DSH_HOME 常常指向用户真实的 ~/.dsh，把参考运行时的缓存与
 * 账本写进那里，等于往用户真实环境里塞实验产物。为什么不写死绝对路径：整个 cep 目录会被
 * 整体移动，写死路径一移动就全部失效。
 * @param {string|undefined} explicit 配置里显式给出的目录。
 * @returns {string} 绝对路径（不作存在性校验，由写入方按需创建）。
 */
export function resolveCepHome(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const value = explicit.trim()
    return isAbsolute(value) ? value : resolve(process.cwd(), value)
  }
  const fromEnv = process.env.CEP_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return resolve(fromEnv.trim())
  }
  return join(CODE_ROOT, '.cep-runtime')
}

/**
 * 归一化场景名：它既做 URL 路径段，也做缓存文件名，因此不能空。
 * @param {unknown} scene 外部传入的场景名。
 * @returns {string} 去首尾空白的场景名。
 */
function normalizeSceneName(scene) {
  if (typeof scene !== 'string' || scene.trim() === '') {
    throw new TypeError('Profile 客户端需要非空的场景名，例如 timeliness-analysis')
  }
  return scene.trim()
}

/**
 * 校验 Profile 的版本与形态，不合法直接抛 ProfileSchemaError。
 *
 * 校验顺序有讲究：先认 schema_version，再认必需字段。反过来时，一份未来版本的 Profile 会
 * 先因为「字段名对不上」报缺字段，运维会去补字段而不是升级运行时——错误提示把人引到
 * 错误的方向上。字段清单只列「运行时自持执行的前提」：稳定段与意图规则为空是合法状态。
 * @param {unknown} profile 响应体。
 * @param {string} scene 请求的场景名。
 * @returns {object} 校验通过的 Profile（原样返回，不改写）。
 * @throws {ProfileSchemaError} 版本或形态不认识时抛出。
 */
export function assertProfile(profile, scene) {
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new ProfileSchemaError(
      'Profile 不是 JSON 对象：CEP 返回的成功响应必须是场景配置产物对象。',
      { scene }
    )
  }
  const version = profile.schema_version
  if (!SUPPORTED_PROFILE_SCHEMA_VERSIONS.includes(version)) {
    throw new ProfileSchemaError(
      'Profile 的 schema_version 为 ' +
        JSON.stringify(version) +
        '，本运行时只认 ' +
        SUPPORTED_PROFILE_SCHEMA_VERSIONS.join('、') +
        '。请升级运行时到匹配版本，或让平台按当前版本重新编译 Profile；' +
        '本运行时不会按旧字段含义猜测新版本产物，因为读错字段比读不到更危险。',
      { scene, schema_version: version, supported: SUPPORTED_PROFILE_SCHEMA_VERSIONS }
    )
  }
  const missing = REQUIRED_PROFILE_FIELDS.filter((key) => profile[key] === undefined || profile[key] === null)
  if (missing.length > 0) {
    throw new ProfileSchemaError(
      'Profile 缺少必需字段：' + missing.join('、') + '。' +
        '这几项是运行时自持执行的前提，缺一项就得回源问 CEP，本次改造收益随之消失，因此拒绝启动。',
      { scene, missing }
    )
  }
  if (profile.profile_name !== scene) {
    throw new ProfileSchemaError(
      'Profile 的 profile_name（' + String(profile.profile_name) + '）与请求的场景（' + scene + '）不一致：' +
        '两者不一致说明缓存或路由串了号，继续用会把 A 场景的口径套到 B 场景上。',
      { scene, profile_name: profile.profile_name }
    )
  }
  if (!Array.isArray(profile.tools)) {
    throw new ProfileSchemaError('Profile 的 tools 必须是数组。', { scene, field: 'tools' })
  }
  const template = profile.turn_template
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    throw new ProfileSchemaError('Profile 的 turn_template 必须是对象（含 content）。', { scene })
  }
  const budget = profile.budget
  if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new ProfileSchemaError('Profile 的 budget 必须是对象（含 max_input 与 output_reserve）。', { scene })
  }
  const maxInput = budget.max_input
  const outputReserve = budget.output_reserve
  if (!Number.isFinite(maxInput) || !Number.isFinite(outputReserve)) {
    throw new ProfileSchemaError('Profile 的 budget.max_input 与 budget.output_reserve 必须是数字。', { scene })
  }
  if (maxInput <= outputReserve) {
    throw new ProfileSchemaError(
      'Profile 的 budget.max_input（' + String(maxInput) + '）必须大于 output_reserve（' + String(outputReserve) + '）：' +
        '两者互不重叠，预留输出不能占用输入额度，否则账本里的预算记录自相矛盾。',
      { scene }
    )
  }
  return profile
}

/**
 * 把毫秒差渲染成一句人可读的时长，用于离线启动告警。
 * @param {number} ms 与当前时刻的差值。
 * @returns {string} 例如 3 分 20 秒。
 */
function describeAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return String(hours) + ' 小时 ' + String(minutes) + ' 分'
  if (minutes > 0) return String(minutes) + ' 分 ' + String(seconds) + ' 秒'
  return String(seconds) + ' 秒'
}

/**
 * 从 SDK 的错误里取出服务端的业务错误码。
 *
 * SDK 只保证 code 是本侧的 cep_api_error（跨包识别判据），服务端的业务码留在
 * details.detail 的响应正文里。还原它不是为好看：账本与排障手册按 PERMISSION_DENIED /
 * PROFILE_NOT_FOUND 分流，只有 cep_api_error 一个码时，「授权被收回」与「场景不存在」
 * 就分不开了。
 * @param {object} error SDK 错误。
 * @returns {string} 业务错误码；取不到时为 UNPARSEABLE_ERROR。
 */
function businessCodeOf(error) {
  const details = error !== null && typeof error === 'object' && error.details !== undefined
    ? error.details
    : {}
  const detail = details !== null && typeof details === 'object' && typeof details.detail === 'string'
    ? details.detail
    : ''
  const matched = /"code"\s*:\s*"([A-Za-z0-9_]+)"/.exec(detail)
  if (matched !== null) return matched[1]
  return 'UNPARSEABLE_ERROR'
}

/**
 * 创建 Profile 客户端。
 *
 * 参数:
 * options.cepBaseUrl: CEP 服务根地址（必填）。
 * options.principal: 主体引用，写入 X-CEP-Principal（必填）。
 * options.scopes: 能力域 scope 列表。
 * options.cacheDir: 磁盘缓存目录；缺省为 CEP_HOME 下的 profiles。
 * options.timeoutMs: 单次请求超时，默认 15000。
 * options.fetchImpl: 注入的 fetch，测试用它隔离网络。
 * options.now: 注入的时钟（返回毫秒），测试用它构造「缓存很旧」的场景。
 * options.logger: 日志门面（info/warn）。
 *
 * 返回:
 * { fetchProfile, readCached, stalenessOf, cachePathOf, memorySize }。
 * @param {object} options 见上。
 * @returns {object} Profile 客户端。
 */
export function createProfileClient(options) {
  const settings = options === null || options === undefined ? {} : options
  const cepBaseUrl = typeof settings.cepBaseUrl === 'string' ? settings.cepBaseUrl.trim() : ''
  if (cepBaseUrl === '') {
    throw new TypeError('createProfileClient 需要非空的 cepBaseUrl，例如 http://127.0.0.1:8010')
  }
  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal.trim()
      : null
  if (principal === null) {
    throw new TypeError('createProfileClient 需要非空的 principal，例如 sub:u-cep-runtime@sf')
  }
  const scopes = Array.isArray(settings.scopes)
    ? settings.scopes.filter((scope) => typeof scope === 'string' && scope.trim() !== '').map((scope) => scope.trim())
    : []
  const cacheDir =
    typeof settings.cacheDir === 'string' && settings.cacheDir.trim() !== ''
      ? settings.cacheDir.trim()
      : join(resolveCepHome(settings.cepHome), 'profiles')
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 15000
  const logger =
    settings.logger === undefined || settings.logger === null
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
  const fetchImpl = (url, init) => {
    const base = typeof settings.fetchImpl === 'function' ? settings.fetchImpl : globalThis.fetch
    if (typeof base !== 'function') return Promise.reject(new Error('当前环境没有可用的 fetch 实现'))
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined
    return base(url, signal === undefined ? init : { ...init, signal })
  }
  /** 进程内缓存：场景名到 { profile, etag, fetchedAt }。 */
  const memory = new Map()
  /**
   * 该场景的磁盘缓存文件路径。
   * @param {string} scene 场景名。
   * @returns {string} 绝对路径。
   */
  function cachePathOf(scene) {
    return profileCachePath(cacheDir, normalizeSceneName(scene))
  }
  /**
   * 读磁盘缓存里的条目（只取 Profile、etag 与缓存时刻，不写盘）。
   *
   * 【为什么不能只靠 SDK 的 readCachedProfile】
   * SDK 在进程内还有一层按「缓存目录加场景」索引的内存缓存。对生产没有影响（一个进程只
   * 挂载一次），但它会让「磁盘上的缓存时刻已经变了」这件事看不出来——而告警要说的恰恰
   * 是磁盘上这份配置是什么时候落下来的。因此缓存时刻与 etag 一律以磁盘为准。
   * @param {string} scene 场景名。
   * @returns {{profile: object, etag: string|null, fetchedAt: string|null}|null} 磁盘条目。
   */
  function diskCacheEntry(scene) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(profileCachePath(cacheDir, scene), 'utf8'))
    } catch {
      return null
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.profile === null || typeof parsed.profile !== 'object') {
      return null
    }
    return {
      profile: parsed.profile,
      etag: typeof parsed.etag === 'string' && parsed.etag !== '' ? parsed.etag : null,
      fetchedAt: typeof parsed.fetchedAt === 'string' && parsed.fetchedAt !== '' ? parsed.fetchedAt : null
    }
  }
  /**
   * 只读缓存，绝不发网络请求。
   *
   * 切换场景时要用「另一个场景的 Profile」，而每一轮对话都不允许回源，因此这条路径是
   * 切换场景时唯一可用的配置来源。缓存不存在就返回 null，由调用方决定沿用当前场景
   * 还是 Fail Closed 地拦住本轮。
   * @param {string} scene 场景名。
   * @returns {{profile: object, etag: string|null, fetchedAt: string|null, source: string}|null} 缓存条目。
   */
  function readCached(scene) {
    const name = normalizeSceneName(scene)
    const inMemory = memory.get(name)
    if (inMemory !== undefined) {
      return { ...inMemory, source: 'memory' }
    }
    const onDisk = diskCacheEntry(name) === null ? readCachedProfile({ cacheDir, scene: name }) : diskCacheEntry(name)
    if (onDisk === null) return null
    memory.set(name, { profile: onDisk.profile, etag: onDisk.etag, fetchedAt: onDisk.fetchedAt })
    return { profile: onDisk.profile, etag: onDisk.etag, fetchedAt: onDisk.fetchedAt, source: 'disk' }
  }
  /**
   * 判定一条缓存条目相对当前时刻是否已超出 Profile 声明的有效期。
   *
   * 三个使用点（离线启动、场景切换、会话内每轮巡检）共用这一份判据：任何一处漏判都会让
   * 「过期口径静默生效」——页面照常出结论，只是结论建立在过期定义上。
   * @param {{fetchedAt: string|null, profile: object}} entry 缓存条目。
   * @param {number} [nowMs] 当前时刻（毫秒），测试可注入。
   * @returns {{ageMs: number|null, ttlSeconds: number, expired: boolean, unknown: boolean}} 新鲜度。
   */
  function stalenessOf(entry, nowMs) {
    const ttlRaw = entry === null || entry === undefined ? undefined : entry.profile.ttl_seconds
    const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 0
    const fetchedAt = entry === null || entry === undefined ? null : entry.fetchedAt
    const current = Number.isFinite(nowMs) ? nowMs : now()
    const parsed = fetchedAt === null ? Number.NaN : Date.parse(fetchedAt)
    if (!Number.isFinite(parsed) || ttlSeconds === 0) {
      return { ageMs: null, ttlSeconds, expired: false, unknown: ttlSeconds === 0 ? false : true }
    }
    const ageMs = Math.max(0, current - parsed)
    return { ageMs, ttlSeconds, expired: ageMs > ttlSeconds * 1000, unknown: false }
  }
  /**
   * 打「用缓存启动」的告警：必须说明原因、缓存时刻、以及是否已超期。
   *
   * 三个信息缺一不可：不说原因，运维会以为配置就是这样；不说缓存时刻，无法判断新旧；
   * 不说是否超期，「继续用」就变成了默认正确。
   * @param {object} result 已转换的拉取结果。
   * @returns {void}
   */
  function warnOffline(result) {
    const cachedAtText = result.fetchedAt === null ? '未知' : result.fetchedAt
    const ageMs = result.fetchedAt === null ? null : now() - Date.parse(result.fetchedAt)
    const staleness = stalenessOf(result)
    logger.warn(
      'CEP 不可达，已用本地缓存 Profile 启动：场景=' + result.scene +
        '，缓存时刻=' + cachedAtText +
        '（距今 ' + describeAge(ageMs === null ? null : ageMs) + '），spec_version=' + String(result.profile.spec_version) +
        (staleness.expired
          ? '，已超出 Profile 声明的有效期 ' + String(staleness.ttlSeconds) + ' 秒，口径很可能已过期'
          : '') +
        '。继续使用的口径可能已过期，CEP 恢复后重启即可刷新。'
    )
  }
  /**
   * 把 SDK 的错误翻成本地错误类。
   *
   * 判定按形态而不是原型链：SdkProfileSchemaError 拒绝启动，SdkProfileUnavailableError
   * 可降级，SdkCepApiError 是「CEP 说不」（不回落缓存），三者处置不同。
   * @param {unknown} error SDK 抛出的异常。
   * @param {string} scene 场景名。
   * @returns {Error} 本地错误。
   */
  function translate(error, scene) {
    if (error instanceof SdkProfileSchemaError) {
      return new ProfileSchemaError(
        '场景 ' + JSON.stringify(scene) + ' 的 Profile 无法识别（拒绝启动）：' + error.message +
          '。请升级运行时到匹配版本，或让平台按当前版本重新编译 Profile。',
        { scene }
      )
    }
    if (error instanceof SdkProfileUnavailableError) {
      return new ProfileUnavailableError(
        'CEP 不可达且本地没有场景 ' + JSON.stringify(scene) + ' 的 Profile 缓存：' +
          '无法在没有任何场景配置的情况下启动。请先确认 CEP 服务可达并完成一次挂载，' +
          '把 Profile 落到 ' + cacheDir + '，之后再断网也能用缓存启动。原因：' + error.message,
        error
      )
    }
    if (error instanceof SdkCepApiError) {
      return new CepApiError({
        code: businessCodeOf(error),
        message: error.message,
        status: error.status,
        allowContinue: error.allowContinue === true,
        details: error.details
      })
    }
    if (error instanceof SdkCepUnavailableError) {
      return new ProfileUnavailableError(
        'CEP 不可达且本地没有场景 ' + JSON.stringify(scene) + ' 的 Profile 缓存（' + error.message + '）：' +
          '请先恢复 CEP 连接完成一次挂载，把 Profile 落到缓存目录。',
        error
      )
    }
    return error
  }
  /**
   * 拉取场景 Profile。
   *
   * 异常:
   * ProfileSchemaError: 版本或形态不认识（拒绝启动）。
   * ProfileUnavailableError: 不可达且无可回落缓存（由调用方按 failOpen 决定降级）。
   * CepApiError: CEP 明确拒绝（403/404/422），不回落缓存。
   * @param {string} scene 场景名，必须与 Spec 的 metadata.name 一致。
   * @returns {Promise<{profile: object, etag: string|null, fetchedAt: string|null,
   * source: string, stale: boolean, scene: string}>} 拉取结果。
   */
  async function fetchProfile(scene) {
    const name = normalizeSceneName(scene)
    let decorated
    try {
      decorated = await sdkFetchProfile({
        cepBaseUrl,
        scene: name,
        principal,
        scopes,
        cacheDir,
        // 告警文案由本层重写：SDK 的通用文案里没有「缓存时刻」与 ttl 判定。
        fetchImpl,
        now
      })
    } catch (error) {
      throw translate(error, name)
    }
    const profile = assertProfile(decorated, name)
    const result = {
      scene: name,
      profile,
      etag: typeof decorated.etag === 'string' && decorated.etag !== '' ? decorated.etag : null,
      fetchedAt: typeof decorated.fetchedAt === 'string' && decorated.fetchedAt !== '' ? decorated.fetchedAt : null,
      source: typeof decorated.source === 'string' && decorated.source !== '' ? decorated.source : 'network',
      stale: decorated.stale === true
    }
    memory.set(name, { profile: result.profile, etag: result.etag, fetchedAt: result.fetchedAt })
    if (result.source === 'offline_cache') {
      // 缓存时刻以磁盘为准：告警说的是「磁盘上这份配置是什么时候落下来的」。
      const onDisk = diskCacheEntry(name)
      if (onDisk !== null && onDisk.fetchedAt !== null) result.fetchedAt = onDisk.fetchedAt
      warnOffline(result)
    } else if (result.source === 'revalidated') {
      logger.info('Profile 未变更（304），复用缓存：场景=' + name + '，ETag=' + String(result.etag))
    } else {
      logger.info(
        '已拉取场景 Profile：场景=' + name +
          '，spec_version=' + String(profile.spec_version) +
          '，工具=' + String(Array.isArray(profile.tools) ? profile.tools.length : 0) +
          '，ETag=' + String(result.etag)
      )
    }
    return result
  }
  return {
    fetchProfile,
    readCached,
    stalenessOf,
    cachePathOf,
    memorySize: () => memory.size
  }
}
