/**
 * Profile 客户端（profile-client）：把场景配置编译产物拉下来，并落一份本地缓存。
 *
 * 【本模块解决什么问题】
 * 改造前，运行时每轮都要向 CEP 发 /v1/context/resolve，场景解析、口径选择、
 * 预算裁剪全在服务端做，运行时只能被动转发。后果有两个已实测的缺陷：
 * 多轮对话第三轮 SCENE_UNRESOLVED，第二轮 query_metric 的 definition_version
 * 静默丢失。根因不在解析链本身，而在 Spec 的 context 只有 budget 与 sources，
 * 没有声明场景级口径的地方——口径只能靠每轮任务文本去命中指标名来倒推。
 *
 * 现在改由 CEP 把场景配置编译成 Profile 下发（GET /v1/profiles/{scene}），
 * 运行时在挂载期取一次，之后就自持执行：稳定段、工具约束、意图规则、轮次模板
 * 全部来自这份产物，不再逐轮回源。Profile 是一份可缓存的静态配置，因此
 * ETag 条件请求与本地落盘是这项改造的核心收益：CEP 挂了，只要本地还有一份
 * 缓存 Profile，运行时照样能按同一套口径启动并工作。
 *
 * 【两条不能混为一谈的失败】
 *   1. CEP 不可达（CepUnavailableError）：这次没拿到新配置，不是「配置错了」。
 *      此时回落本地缓存是正确处置，且必须往 stderr 打一行明显警告（含缓存时间），
 *      否则运维会以为正在用最新配置。
 *   2. CEP 给出了结论但拒绝（CepApiError：403 无 scope、404 无此场景、
 *      422 场景不可装载）：这是配置或授权问题，用旧缓存继续跑等于拿一份过期
 *      口径冒充当前口径，必须原样上抛，由 failOpen 策略决定是否整体降级。
 *      注意 failOpen 只处理「连不上」，不处理「CEP 说不」。
 *
 * 【缓存形态】
 *   内存：进程内 Map，304 时直接复用，不发第二遍解析。
 *   磁盘：<CEP_HOME>/profiles/<scene>.json，包一层元数据（etag 与缓存时刻），
 *     这样重启进程后仍能做条件请求，也能在离线时读到缓存时间。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串，避免嵌入 YAML / JSON 时产生转义歧义。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CepUnavailableError, createJsonTransport } from './cep-client.js'

/**
 * 本运行时认识的 Profile schema 版本。
 *
 * 不认识就拒绝启动，而不是「尽量兼容」：Profile 是执行说明，字段语义变了还照旧
 * 解释，会得到一份字段都在、含义不对的配置——那种失败比装不上更难排查。
 */
export const SUPPORTED_PROFILE_SCHEMA_VERSIONS = Object.freeze([1])

/** 磁盘缓存的外层结构标识，用于识别旧格式（旧格式按无缓存处理）。 */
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

/** 本模块自身所在目录，用于从文件位置推导默认 CEP_HOME。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 运行时包根目录（src 的上一级）。 */
const RUNTIME_ROOT = resolve(MODULE_DIR, '..')

/** 代码根目录（runtime 的上一级），与 Makefile 里的 CEP_HOME 同级。 */
const CODE_ROOT = resolve(RUNTIME_ROOT, '..')

/**
 * Profile 的形态或版本不符合本运行时的约定。
 *
 * 这类错误一律「拒绝启动」而不是降级：拿到了产物但读不懂，说明两侧版本对不上，
 * 继续跑只会用错误的字段含义解释当前配置。
 */
export class ProfileSchemaError extends Error {
  /**
   * 参数:
   *   message: 中文说明（全角标点），面向运维。
   *   details: 结构化补充信息，例如 scene 与 missing 字段清单。
   */
  constructor(message, details) {
    super(message)
    this.name = 'ProfileSchemaError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/**
 * 既拿不到 Profile，也没有可用的本地缓存。
 *
 * 与 ProfileSchemaError 的区别：这里的问题是「没拿到」，不是「读不懂」，
 * 因此 failOpen 可以据此整体降级（注册占位段、不注册工具）。
 */
export class ProfileUnavailableError extends Error {
  /**
   * 参数:
   *   message: 中文说明。
   *   cause: 底层异常（通常是 CepUnavailableError），便于定位端口还是 DNS。
   */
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
 * 为什么不认 DSH_HOME：宿主的 DSH_HOME 常常指向用户真实的 ~/.dsh，把参考运行时的
 * Profile 缓存与本地账本写进那里，等于往用户真实环境里塞实验产物。隔离 home 由
 * Makefile 用 CEP_HOME 显式指定；不指定时缺省值本身就等于 Makefile 的
 * $(CURDIR)/.cep-runtime，因此两种跑法落在同一处，不会出现「命令行一份、测试一份」。
 *
 * 为什么不写死绝对路径：整个 cep 目录会被整体移动，写死路径一移动就全部失效。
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
 * 把毫秒时间戳渲染成带 +08:00 偏移的 ISO 8601 字符串。
 *
 * 为什么固定用 +08:00：账本与缓存都按 Asia/Shanghai 分目录与显示（服务端
 * MANIFEST_TIMEZONE_NAME 同此约定），上海自 1991 年起不用夏令时，固定偏移与
 * 真实时区等价，且不依赖宿主 tzdata。
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 形如 2026-12-08T14:37:55+08:00。
 */
function isoWithOffset(epochMs) {
  const shifted = new Date(epochMs + 8 * 3600 * 1000)
  const text = shifted.toISOString()
  return text.slice(0, 19) + '+08:00'
}

/**
 * 把毫秒差渲染成一句人可读的时长，用于离线启动告警。
 * @param {number} ms 与当前时刻的差值（正数表示已过去多久）。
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
 * 归一化场景名：场景名既做 URL 路径段，也做缓存文件名，因此不能空。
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
 * 校验 Profile 的版本与形态，不合法直接抛 ProfileSchemaError。
 *
 * 校验顺序是有讲究的：先认 schema_version，再认必需字段。反过来时，一份未来
 * 版本的 Profile 会先因为「字段名对不上」报出缺字段，运维会去补字段，而不是
 * 去升级运行时——错误提示把人引到错误的方向上。
 * @param {unknown} profile 响应体。
 * @param {string} scene 请求的场景名。
 * @returns {object} 校验通过的 Profile（原样返回，不改写）。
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
        '这几项是运行时自持执行的前提（稳定段、工具约束、预算、意图规则、轮次模板、失败策略），' +
        '缺一项就得回源问 CEP，本次改造收益随之消失，因此拒绝启动。',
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
 * 创建 Profile 客户端。
 *
 * 参数:
 *   options.cepBaseUrl: CEP 服务根地址，例如 http://127.0.0.1:8010（必填）。
 *   options.principal: 主体引用，写入 X-CEP-Principal（必填，Profile 读取需要鉴权）。
 *   options.scopes: 能力域 scope 列表；为空时服务端会 403，故必须非空。
 *   options.cacheDir: 磁盘缓存目录；缺省为 <CEP_HOME>/profiles。
 *   options.timeoutMs: 单次请求超时，默认 15000。
 *   options.fetchImpl: 注入的 fetch，测试用它隔离网络。
 *   options.now: 注入的时钟（返回毫秒），测试用它构造「缓存很旧」的场景。
 *   options.logger: 日志门面（info/warn）；缺省时 warn 直接写 stderr。
 *
 * 返回:
 *   { fetchProfile, readCached, cachePathOf, memorySize }。
 */
export function createProfileClient(options) {
  const settings = options === null || options === undefined ? {} : options
  const transport =
    settings.transport === undefined || settings.transport === null
      ? createJsonTransport({
          baseUrl: settings.cepBaseUrl,
          timeoutMs: settings.timeoutMs === undefined ? 15000 : settings.timeoutMs,
          fetchImpl: settings.fetchImpl
        })
      : settings.transport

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

  /** 进程内缓存：场景名到 { profile, etag, fetchedAt }。 */
  const memory = new Map()

  /**
   * 该场景的磁盘缓存文件路径。
   * @param {string} scene 场景名。
   * @returns {string} 绝对路径。
   */
  function cachePathOf(scene) {
    return join(cacheDir, normalizeSceneName(scene) + '.json')
  }

  /**
   * 读磁盘缓存；不存在或格式不对时返回 null（不抛错）。
   *
   * 为什么把坏缓存当无缓存：一份读不出来的缓存与没有缓存等价，但如果这里抛错，
   * 挂载就会因为一个可修复的本地文件而失败，反而丢掉了「CEP 可达时重新拉取」的机会。
   * @param {string} scene 场景名。
   * @returns {{profile: object, etag: string|null, fetchedAt: string}|null} 缓存条目。
   */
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

  /**
   * 写磁盘缓存；失败只告警，不影响本次启动。
   * @param {string} scene 场景名。
   * @param {object} entry 缓存条目。
   * @returns {void}
   */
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
   *
   * 语义解析切换场景时需要「另一个场景的 Profile」，而每一轮对话都不允许回源，
   * 因此这条路径是切换场景时唯一可用的配置来源。缓存不存在就返回 null，由调用方
   * 决定 Fail Closed 还是沿用当前场景。
   * @param {string} scene 场景名。
   * @returns {{profile: object, etag: string|null, fetchedAt: string|null, source: string}|null} 缓存条目。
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
   * 为什么抽成公共函数而不是各调用点各算一遍：新鲜度有三个使用点——离线启动、
   * 场景切换、会话内每轮巡检。三处若各写一遍 ageMs 与 ttl 的比较，任何一处
   * 漏判都会让「过期口径静默生效」，而这恰恰是最难发现的一类失效（页面照常
   * 出结论，只是结论建立在过期定义上）。判据只有一份，改的时候不会漏。
   *
   * 返回值里的 expired 只在「能算出年龄且 ttl 为正」时才可能为真：缓存时间戳
   * 缺失或损坏时不能断言新鲜（那等于乐观假设），也不能断言过期（那会误报），
   * 用 unknown 表达第三种状态，由调用方决定怎么提示。
   *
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
   * 拉取场景 Profile（带 ETag 条件请求）。
   *
   * 参数:
   *   scene: 场景名，必须与 Spec 的 metadata.name 一致。
   *
   * 返回:
   *   { profile, etag, fetchedAt, source, stale }。
   *   source 取 network（新拉取）、revalidated（304 复用内存）、offline_cache（CEP 不可达用缓存）。
   *
   * 异常:
   *   ProfileSchemaError: 版本或形态不认识（拒绝启动）。
   *   ProfileUnavailableError: 不可达且无可回落缓存（由调用方按 failOpen 决定降级）。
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
      response = await transport.request('GET', '/v1/profiles/' + encodeURIComponent(name), {
        headers,
        acceptStatuses: [304],
        // Profile 的键名必须逐字保留（schema_version、stable_sections 等），
        // 不做 camelCase 翻译：它是配置产物，不是 JS 侧的 API 响应。
        camelize: false
      })
    } catch (error) {
      if (error instanceof CepUnavailableError) {
        const fallback = readCached(name)
        if (fallback !== null) {
          const cachedAtText = fallback.fetchedAt === null ? '未知' : fallback.fetchedAt
          const ageMs = fallback.fetchedAt === null ? null : now() - Date.parse(fallback.fetchedAt)
          const ageText = ageMs === null ? '未知' : describeAge(ageMs)
          // Profile 自带 ttl_seconds（服务端声明的「这份配置多久内可视为新鲜」）。
          // 离线时用它把「用了旧缓存」从一句提醒变成一条可判定的告警：超过 ttl
          // 就明确说超期，运维才知道该不该让这次运行产出结论。
          const { ttlSeconds, expired } = stalenessOf(fallback)
          logger.warn(
            'CEP 不可达，已用本地缓存 Profile 启动：场景=' + name +
              '，缓存时刻=' + cachedAtText +
              '（距今 ' + ageText + '），spec_version=' + String(fallback.profile.spec_version) +
              (expired
                ? '，已超出 Profile 声明的有效期 ' + String(ttlSeconds) + ' 秒，口径很可能已过期'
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
            '无法在没有任何场景配置的情况下启动。请先确认 CEP 服务可达并完成一次挂载，' +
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
            '这通常意味着缓存文件在两次请求之间被删掉，请删除 If-None-Match 相关状态后重试。',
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

    const profile = assertProfile(response.payload, name)
    const etag = headerOf(response.headers, 'etag')
    const fetchedAt = isoWithOffset(now())
    const entry = { profile, etag, fetchedAt }
    memory.set(name, entry)
    writeDiskCache(name, entry)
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
    /**
     * 内存缓存的场景数，用于测试与诊断（不暴露内部 Map）。
     * @returns {number} 条数。
     */
    memorySize: () => memory.size
  }
}
