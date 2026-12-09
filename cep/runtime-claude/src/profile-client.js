/**
 * Profile 客户端（profile-client）：把场景配置编出来的执行说明拉下来并落一份本地缓存。
 *
 * 【这是什么样的产物】
 * Profile 不是「一份上下文包」，而是一份可缓存的场景执行说明：稳定段、工具约束、
 * 意图规则、轮次模板全部在里面。运行时在挂载期取一次，之后就自持执行，不再逐轮
 * 回源问 CEP「这一轮该带什么上下文」。因此本模块的两个核心收益是：
 *   1. ETag 条件请求：配置没变时服务端只回 304，省掉整份产物的传输与再解析；
 *   2. 本地落盘：CEP 挂了，只要本地还有一份缓存，运行时照样按同一套口径启动。
 *
 * 【能力供给的形态（与需求一对应）】
 * Profile 里的 tools[] 与 providers[] 带 channel 与 channel_config，描述的是
 * 「怎么接」（MCP server 启动描述、Skill 路径、CLI 命令），不是「去哪代取数」。
 * 本模块只负责把这份描述完整取回，绝不改写、也不补全成 HTTP 端口——补全等于把
 * 「给接入方式」偷偷换回「代取数据」。取数由宿主原生能力直连 Provider 完成。
 *
 * 【两条不能混为一谈的失败】
 *   1. CEP 不可达：这次没拿到新配置，不是配置错了。回落本地缓存是正确处置，
 *      且必须往 stderr 打一行明显警告（含缓存时刻与是否超过 ttl），否则运维会
 *      以为正在用最新配置。
 *   2. CEP 给出结论但拒绝（403 无 scope、404 无此场景、422 场景不可装载）：
 *      这是配置或授权问题。用旧缓存继续跑等于拿过期口径冒充当前口径，必须原样
 *      上抛。注意：failOpen 只处理「连不上」，不处理「CEP 说不」。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { describeDuration, isoWithOffset, resolveClaudeHome } from './paths.js'

/**
 * 本运行时认识的 Profile schema 版本。
 *
 * 不认识就拒绝启动，而不是「尽量兼容」：Profile 是执行说明，字段语义变了还照旧
 * 解释，会得到一份字段都在、含义不对的配置——那种失败比装不上更难排查。
 */
export const SUPPORTED_PROFILE_SCHEMA_VERSIONS = Object.freeze([1])

/** 磁盘缓存的外层结构标识；旧格式按无缓存处理。 */
export const PROFILE_CACHE_SCHEMA = 'cep-profile-cache/v1'

/** Profile 里缺一不可的字段（schema_version 单独先校验，故不在此列）。 */
const REQUIRED_PROFILE_FIELDS = Object.freeze([
  'profile_name',
  'spec_version',
  'spec_hash',
  'stable_sections',
  'tools',
  'budget',
  'policy',
  'intent_rules',
  'turn_template',
  'fail_closed'
])

/**
 * CEP 明确拒绝（403/404/422 等）时抛出。
 *
 * 与「不可达」分开建类的原因很实际：前者要人去改配置或补授权，后者等网络恢复即可。
 * 混成一个异常，调用方就只能按字符串猜，最终一定有人把 403 也当网络问题重试。
 */
export class CepApiError extends Error {
  /**
   * 参数:
   *   message: 中文说明。
   *   details: { status, scene, body } 结构化补充。
   */
  constructor(message, details) {
    super(message)
    this.name = 'CepApiError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/** CEP 连不上（DNS、拒绝连接、超时）时抛出。 */
export class CepUnavailableError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CepUnavailableError'
    this.cause = cause
  }
}

/** Profile 的形态或版本不符合约定：一律拒绝启动，不降级。 */
export class ProfileSchemaError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'ProfileSchemaError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/** 既拿不到 Profile，也没有可用的本地缓存。 */
export class ProfileUnavailableError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ProfileUnavailableError'
    this.cause = cause
  }
}

/**
 * 归一化场景名：它既做 URL 路径段也做缓存文件名，因此不能为空。
 * @param {unknown} scene 外部传入的场景名。
 * @returns {string} 去掉首尾空白的场景名。
 */
function normalizeSceneName(scene) {
  if (typeof scene !== 'string' || scene.trim() === '') {
    throw new TypeError('profile-client 需要非空的场景名，例如 timeliness-analysis')
  }
  return scene.trim()
}

/**
 * 从响应头里取一个头，兼容真 Headers 与测试里的普通对象。
 * @param {unknown} headers 响应头容器。
 * @param {string} name 头名（大小写不敏感）。
 * @returns {string|null} 头值。
 */
function headerOf(headers, name) {
  if (headers === null || headers === undefined) return null
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' && value !== '' ? value : null
  }
  if (typeof headers !== 'object') return null
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    const value = headers[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/**
 * 校验 Profile 的版本与形态，不合法直接抛 ProfileSchemaError。
 *
 * 校验顺序有讲究：先认 schema_version，再认必需字段。反过来时，一份未来版本的
 * Profile 会先因为「字段名对不上」报出缺字段，运维会去补字段而不是去升级运行时
 * ——错误提示把人引到错误的方向上。
 * @param {unknown} profile 响应体。
 * @param {string} scene 请求的场景名。
 * @returns {object} 校验通过的 Profile（原样返回，不改写）。
 */
export function assertProfile(profile, scene) {
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new ProfileSchemaError(
      'Profile 不是 JSON 对象：CEP 的成功响应必须是场景配置产物对象。',
      { scene }
    )
  }

  const version = profile.schema_version
  if (!SUPPORTED_PROFILE_SCHEMA_VERSIONS.includes(version)) {
    throw new ProfileSchemaError(
      'Profile 的 schema_version 为 ' + JSON.stringify(version) +
        '，本运行时只认 ' + SUPPORTED_PROFILE_SCHEMA_VERSIONS.join('、') + '。' +
        '请把运行时升级到匹配版本，或让平台按当前版本重新编译 Profile；' +
        '本运行时不会按旧字段含义猜测新版本产物，因为读错字段比读不到更危险。',
      { scene, schema_version: version, supported: SUPPORTED_PROFILE_SCHEMA_VERSIONS }
    )
  }

  const missing = REQUIRED_PROFILE_FIELDS.filter(
    (key) => profile[key] === undefined || profile[key] === null
  )
  if (missing.length > 0) {
    throw new ProfileSchemaError(
      'Profile 缺少必需字段：' + missing.join('、') + '。' +
        '这几项是运行时自持执行的前提（稳定段、工具约束、预算、意图规则、轮次模板、' +
        '失败策略），缺一项就得回源问 CEP，本次改造的收益随之消失，因此拒绝启动。',
      { scene, missing }
    )
  }

  if (profile.profile_name !== scene) {
    throw new ProfileSchemaError(
      'Profile 的 profile_name（' + String(profile.profile_name) + '）与请求的场景（' +
        scene + '）不一致：两者不一致说明缓存或路由串了号，' +
        '继续用会把 A 场景的口径套到 B 场景上。',
      { scene, profile_name: profile.profile_name }
    )
  }

  for (const key of ['stable_sections', 'tools', 'intent_rules']) {
    if (!Array.isArray(profile[key])) {
      throw new ProfileSchemaError('Profile 的 ' + key + ' 必须是数组。', { scene, field: key })
    }
  }

  const template = profile.turn_template
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    throw new ProfileSchemaError('Profile 的 turn_template 必须是对象（含 content）。', { scene })
  }

  const budget = profile.budget
  if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new ProfileSchemaError(
      'Profile 的 budget 必须是对象（含 max_input 与 output_reserve）。',
      { scene }
    )
  }
  if (!Number.isFinite(budget.max_input) || !Number.isFinite(budget.output_reserve)) {
    throw new ProfileSchemaError(
      'Profile 的 budget.max_input 与 budget.output_reserve 必须是数字。',
      { scene }
    )
  }
  if (budget.max_input <= budget.output_reserve) {
    throw new ProfileSchemaError(
      'Profile 的 budget.max_input（' + String(budget.max_input) + '）必须大于 ' +
        'output_reserve（' + String(budget.output_reserve) + '）：两者互不重叠，' +
        '预留输出不能占用输入额度，否则账本里的预算记录自相矛盾。',
      { scene }
    )
  }

  return profile
}

/**
 * 创建 Profile 客户端。
 *
 * 参数:
 *   options.cepBaseUrl: CEP 服务根地址，例如 http://127.0.0.1:8010（必填）。
 *   options.principal: 主体引用，写入 X-CEP-Principal（必填）。
 *   options.scopes: 能力域 scope 列表。
 *   options.cacheDir: 磁盘缓存目录；缺省为 <claude-home>/profiles。
 *   options.timeoutMs: 单次请求超时，默认 15000。
 *   options.fetchImpl: 注入的 fetch，测试用它隔离网络。
 *   options.now: 注入的时钟（返回毫秒）。
 *   options.logger: 日志门面（info/warn）；缺省 warn 直接写 stderr。
 *
 * 返回:
 *   { fetchProfile, readCached, stalenessOf, cachePathOf, memorySize, requestLog }
 */
export function createProfileClient(options) {
  const settings = options === null || options === undefined ? {} : options

  const cepBaseUrl = typeof settings.cepBaseUrl === 'string' ? settings.cepBaseUrl.trim() : ''
  if (cepBaseUrl === '') {
    throw new TypeError('createProfileClient 需要非空的 cepBaseUrl，例如 http://127.0.0.1:8010')
  }
  const baseUrl = cepBaseUrl.replace(/\/+$/, '')

  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal.trim()
      : null
  if (principal === null) {
    throw new TypeError('createProfileClient 需要非空的 principal，例如 sub:u-cep-runtime@sf')
  }

  const scopes = Array.isArray(settings.scopes)
    ? settings.scopes
        .filter((scope) => typeof scope === 'string' && scope.trim() !== '')
        .map((scope) => scope.trim())
    : []

  const cacheDir =
    typeof settings.cacheDir === 'string' && settings.cacheDir.trim() !== ''
      ? settings.cacheDir.trim()
      : join(resolveClaudeHome(settings.claudeHome), 'profiles')

  const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : 15000
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const fetchImpl = typeof settings.fetchImpl === 'function' ? settings.fetchImpl : globalThis.fetch
  const logger =
    settings.logger === undefined || settings.logger === null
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

  /** 进程内缓存：场景名到 { profile, etag, fetchedAt }。 */
  const memory = new Map()

  /**
   * 请求留痕：每条为 { at, method, path, status }。
   *
   * 为什么连请求都记：R7 要证明「挂载后不再回源问上下文」。这份日志是那条断言
   * 的唯一证据来源——只凭代码里「没有第二次调用」的自我声明，等于自证清白。
   */
  const requestLog = []

  /** 该场景的磁盘缓存文件路径。 */
  function cachePathOf(scene) {
    return join(cacheDir, normalizeSceneName(scene) + '.json')
  }

  /** 读磁盘缓存；不存在或格式不对时返回 null（不抛错）。 */
  function readDiskCache(scene) {
    let raw
    try {
      raw = readFileSync(cachePathOf(scene), 'utf8')
    } catch {
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      logger.warn('本地 Profile 缓存不是合法 JSON，按无缓存处理：' + cachePathOf(scene))
      return null
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.schema !== PROFILE_CACHE_SCHEMA ||
      parsed.profile === null ||
      typeof parsed.profile !== 'object'
    ) {
      logger.warn('本地 Profile 缓存格式不认识，按无缓存处理：' + cachePathOf(scene))
      return null
    }
    return {
      profile: parsed.profile,
      etag: typeof parsed.etag === 'string' && parsed.etag !== '' ? parsed.etag : null,
      fetchedAt: typeof parsed.fetched_at === 'string' && parsed.fetched_at !== '' ? parsed.fetched_at : null
    }
  }

  /** 写磁盘缓存；失败只告警，不影响本次启动。 */
  function writeDiskCache(scene, entry) {
    const target = cachePathOf(scene)
    const payload = {
      schema: PROFILE_CACHE_SCHEMA,
      scene,
      etag: entry.etag,
      fetched_at: entry.fetchedAt,
      profile: entry.profile
    }
    try {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, JSON.stringify(payload), 'utf8')
    } catch (error) {
      logger.warn('写入本地 Profile 缓存失败（不影响本次运行）：' + target + '，' + String(error))
    }
  }

  /**
   * 只读缓存，绝不发网络请求。
   * @param {string} scene 场景名。
   * @returns {{profile: object, etag: string|null, fetchedAt: string|null, source: string}|null}
   */
  function readCached(scene) {
    const name = normalizeSceneName(scene)
    const inMemory = memory.get(name)
    if (inMemory !== undefined) {
      return {
        profile: inMemory.profile,
        etag: inMemory.etag,
        fetchedAt: inMemory.fetchedAt,
        source: 'memory'
      }
    }
    const onDisk = readDiskCache(name)
    if (onDisk === null) return null
    memory.set(name, onDisk)
    return {
      profile: onDisk.profile,
      etag: onDisk.etag,
      fetchedAt: onDisk.fetchedAt,
      source: 'disk'
    }
  }

  /**
   * 判定一条缓存条目相对当前时刻是否已超出 Profile 声明的有效期。
   *
   * 三种状态而不是两种：缓存时间戳缺失或 ttl 缺失时既不能断言新鲜（那是乐观假设），
   * 也不能断言过期（那是误报），用 unknown 表达，由调用方决定怎么提示。
   * @param {{fetchedAt: string|null, profile: object}} entry 缓存条目。
   * @param {number} [nowMs] 当前时刻（毫秒）。
   * @returns {{ageMs: number|null, ttlSeconds: number, expired: boolean, unknown: boolean}}
   */
  function stalenessOf(entry, nowMs) {
    const ttlRaw = entry === null || entry === undefined ? undefined : entry.profile.ttl_seconds
    const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 0
    const fetchedAt = entry === null || entry === undefined ? null : entry.fetchedAt
    const current = Number.isFinite(nowMs) ? nowMs : now()
    const parsed = fetchedAt === null ? Number.NaN : Date.parse(fetchedAt)
    if (!Number.isFinite(parsed) || ttlSeconds === 0) {
      return { ageMs: null, ttlSeconds, expired: false, unknown: ttlSeconds !== 0 }
    }
    const ageMs = Math.max(0, current - parsed)
    return { ageMs, ttlSeconds, expired: ageMs > ttlSeconds * 1000, unknown: false }
  }

  /**
   * 发一次 HTTP 请求，把「连不上」与「CEP 说不」分门别类。
   * @returns {Promise<{status: number, headers: object, text: string}>}
   */
  async function request(method, path, headers) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const entry = { at: now(), method, path, status: null }
    requestLog.push(entry)
    let response
    try {
      response = await fetchImpl(baseUrl + path, {
        method,
        headers,
        signal: controller.signal
      })
    } catch (error) {
      entry.status = 'unreachable'
      const cause = error === null || error === undefined ? {} : error
      const reason = cause.name === 'AbortError'
        ? '请求超时（' + String(timeoutMs) + ' 毫秒）'
        : String(cause.message === undefined ? cause : cause.message)
      throw new CepUnavailableError(
        'CEP 不可达：' + method + ' ' + baseUrl + path + ' 失败（' + reason + '）。',
        error
      )
    } finally {
      clearTimeout(timer)
    }
    entry.status = response.status
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    return { status: response.status, headers: response.headers, text }
  }

  /**
   * 拉取场景 Profile（带 ETag 条件请求）。
   *
   * 参数:
   *   scene: 场景名，必须与 Spec 的 metadata.name 一致。
   *
   * 返回:
   *   { profile, etag, fetchedAt, source, stale }。source 取 network、revalidated
   *   或 offline_cache。
   *
   * 异常:
   *   ProfileSchemaError: 版本或形态不认识（拒绝启动）。
   *   ProfileUnavailableError: 不可达且无可回落缓存。
   *   CepApiError: CEP 明确拒绝（403/404/422），不回落缓存。
   */
  async function fetchProfile(scene) {
    const name = normalizeSceneName(scene)
    const cached = readCached(name)

    const headers = {}
    if (principal !== null) headers['X-CEP-Principal'] = principal
    if (scopes.length > 0) headers['X-CEP-Scopes'] = scopes.join(',')
    // 304 的前提是带上一次拿到的 ETag；没有缓存就不要发条件请求（会退化成 200）。
    if (cached !== null && typeof cached.etag === 'string' && cached.etag !== '') {
      headers['If-None-Match'] = cached.etag
    }

    let response
    try {
      response = await request('GET', '/v1/profiles/' + encodeURIComponent(name), headers)
    } catch (error) {
      if (error instanceof CepUnavailableError) {
        const fallback = readCached(name)
        if (fallback !== null) {
          const cachedAtText = fallback.fetchedAt === null ? '未知' : fallback.fetchedAt
          const staleness = stalenessOf(fallback)
          const ageText = staleness.ageMs === null ? '未知' : describeDuration(staleness.ageMs)
          // Profile 自带 ttl_seconds（服务端声明的「这份配置多久内算新鲜」）。
          // 离线时用它把「用了旧缓存」从一句提醒变成一条可判定的告警：超过 ttl
          // 就明确说超期，运维才知道该不该让这次运行产出结论。
          logger.warn(
            'CEP 不可达，已用本地缓存 Profile 启动：场景=' + name +
              '，缓存时刻=' + cachedAtText + '（距今 ' + ageText + '），' +
              'spec_version=' + String(fallback.profile.spec_version) +
              (staleness.expired
                ? '，已超出 Profile 声明的有效期 ' + String(staleness.ttlSeconds) + ' 秒，口径很可能已过期'
                : '') +
              '。继续使用的口径可能已过期，CEP 恢复后重启即可刷新。'
          )
          return {
            profile: fallback.profile,
            etag: fallback.etag,
            fetchedAt: fallback.fetchedAt,
            source: 'offline_cache',
            stale: true
          }
        }
        throw new ProfileUnavailableError(
          'CEP 不可达且本地没有场景 ' + name + ' 的 Profile 缓存：' +
            '无法在没有任何场景配置的情况下启动。请先确认 CEP 可达并完成一次挂载，' +
            '把 Profile 落到 ' + cacheDir + '，之后再断网也能用缓存启动。',
          error
        )
      }
      throw error
    }

    if (response.status === 304) {
      if (cached === null) {
        throw new ProfileSchemaError(
          'CEP 返回 304 但本地没有对应缓存：' + name + '。' +
            '这通常意味着缓存文件在两次请求之间被删掉，请清掉 If-None-Match 相关状态后重试。',
          { scene: name }
        )
      }
      memory.set(name, {
        profile: cached.profile,
        etag: cached.etag,
        fetchedAt: cached.fetchedAt
      })
      logger.info('Profile 未变更（304），复用缓存：场景=' + name + '，ETag=' + String(cached.etag))
      return {
        profile: cached.profile,
        etag: cached.etag,
        fetchedAt: cached.fetchedAt,
        source: 'revalidated',
        stale: false
      }
    }

    if (response.status < 200 || response.status >= 300) {
      throw new CepApiError(
        'CEP 拒绝了 Profile 请求：' + name + '，HTTP ' + String(response.status) + '。' +
          '这是配置或授权问题，不是网络问题，因此不会回落本地缓存——' +
          '拿旧缓存继续跑等于用过期口径冒充当前口径。请核对场景是否已发布、' +
          '主体是否具备 context.read 与 tool.read 授权。',
        { status: response.status, scene: name, body: response.text.slice(0, 500) }
      )
    }

    let payload
    try {
      payload = JSON.parse(response.text)
    } catch {
      throw new ProfileSchemaError(
        'CEP 返回的 Profile 不是合法 JSON：场景=' + name + '。',
        { scene: name }
      )
    }

    const profile = assertProfile(payload, name)
    const etag = headerOf(response.headers, 'etag')
    const fetchedAt = isoWithOffset(now())
    const next = { profile, etag, fetchedAt }
    memory.set(name, next)
    writeDiskCache(name, next)
    logger.info(
      '已拉取场景 Profile：场景=' + name +
        '，spec_version=' + String(profile.spec_version) +
        '，稳定段=' + String(profile.stable_sections.length) +
        '，工具=' + String(profile.tools.length) +
        '，ETag=' + String(etag)
    )
    return { profile, etag, fetchedAt, source: 'network', stale: false }
  }

  return {
    fetchProfile,
    readCached,
    stalenessOf,
    cachePathOf,
    cepBaseUrl: baseUrl,
    cacheDir,
    requestLog,
    /** 内存缓存的场景数，用于测试与诊断（不暴露内部 Map）。 */
    memorySize: () => memory.size
  }
}
