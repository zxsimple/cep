/**
 * Profile 客户端（profile-client）：从 CEP 拉一份场景 Profile，并落一份本地缓存。
 *
 * 【这个模块解决什么问题】
 * 场景配置由 CEP 编译成 Profile 下发（GET /v1/profiles/{scene}），运行时在挂载期
 * 取一次，之后就自持执行。Profile 是可缓存的静态配置，因此 ETag 条件请求与本地
 * 落盘是这项改造的核心收益：CEP 挂了，只要本地还有一份缓存 Profile，运行时照样
 * 能按同一套口径启动并工作。
 *
 * 【两条不能混为一谈的失败】
 *   1. CEP 不可达：这次没拿到新配置，不是「配置错了」。回落本地缓存是正确处置，
 *      且必须告警并带上缓存时刻，否则运维会以为正在用最新配置。
 *   2. CEP 给出结论但拒绝（403 无 scope、404 无此场景、422 场景不可装载）：
 *      这是配置或授权问题，用旧缓存继续跑等于拿过期口径冒充当前口径，必须原样上抛。
 *
 * 【ETag 只能来自服务端响应头】
 * 这是个踩过的坑：用 spec_hash 之类的本地摘要自己算 ETag，看似等价，实际上
 * 服务端在「内容没变但元数据变了」时会回 200 而不是 304，而自算的 ETag 又永远不会
 * 与服务端对齐。条件请求的前提是两边用同一个值，这个值只可能来自服务端。
 *
 * 【本文件为什么允许 IO】
 * 它是七个核心函数里唯二的非纯函数（另一个是 checkDecoupled）。网络、时钟、磁盘
 * 都是它的职责范围；但它仍然不读 process.env、不读 process.execPath：
 * CEP 地址、缓存目录全部由调用方显式传入。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  CepApiError,
  CepUnavailableError,
  ProfileSchemaError,
  ProfileUnavailableError,
  isPlainObject
} from './errors.js'

/** 本运行时认识的 Profile schema 版本。不认识就拒绝启动，不猜字段含义。 */
export const SUPPORTED_PROFILE_SCHEMA_VERSIONS = Object.freeze([1])

/**
 * 按数组遍历的 Profile 字段。
 *
 * 只列「不是数组就会静默出错」的那些：遍历对象会抛错、遍历 undefined 什么都不做，
 * 两种表现都是「配置看着在、实际没生效」，而调用方只会看到「工具一个都没有」。
 */
const PROFILE_ARRAY_FIELDS = Object.freeze(['stable_sections', 'tools', 'providers', 'intent_rules'])

/** 磁盘缓存的外层结构标识，用于识别旧格式（旧格式按无缓存处理）。 */
export const PROFILE_CACHE_SCHEMA = 'cep-profile-cache/v1'

/** 请求路径前缀。 */
const PROFILE_PATH_PREFIX = '/v1/profiles/'

/** 进程内缓存：键是 缓存目录 加 场景名，值是缓存条目。 */
const memoryCache = new Map()

/**
 * 归一化场景名：去首尾空白，空名直接拒绝。
 * @param {unknown} scene 场景名。
 * @returns {string} 归一化后的场景名。
 */
export function normalizeSceneName(scene) {
  const name = typeof scene === 'string' ? scene.trim() : ''
  if (name === '') {
    throw new TypeError('fetchProfile 需要 scene（场景名）：空场景名无法定位要拉哪份 Profile。')
  }
  return name
}

/**
 * 计算场景缓存文件路径。
 * @param {string} cacheDir 缓存目录。
 * @param {string} scene 场景名。
 * @returns {string} 缓存文件绝对路径。
 */
export function profileCachePath(cacheDir, scene) {
  return join(cacheDir, normalizeSceneName(scene) + '.json')
}

/**
 * 读本地缓存（进程内优先，其次磁盘）。
 *
 * 读到坏文件时告警并按无缓存处理：一份解不开的缓存不能变成启动失败，
 * 也不能被当成有效配置继续跑。
 * @param {object} options {cacheDir, scene, logger}。
 * @returns {{profile: object, etag: string|null, fetchedAt: string|null, cachePath: string}|null} 缓存条目。
 */
export function readCachedProfile(options) {
  const settings = isPlainObject(options) ? options : {}
  const cacheDir = typeof settings.cacheDir === 'string' ? settings.cacheDir.trim() : ''
  const scene = normalizeSceneName(settings.scene)
  if (cacheDir === '') return null
  const cachePath = profileCachePath(cacheDir, scene)
  const memoryKey = cacheDir + '::' + scene
  const inMemory = memoryCache.get(memoryKey)
  if (inMemory !== undefined) return { ...inMemory, cachePath }

  let raw
  try {
    raw = readFileSync(cachePath, 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    warn(settings.logger, '本地 Profile 缓存不是合法 JSON，按无缓存处理：' + cachePath)
    return null
  }
  if (isPlainObject(parsed) === false || parsed.schema !== PROFILE_CACHE_SCHEMA || isPlainObject(parsed.profile) === false) {
    warn(settings.logger, '本地 Profile 缓存格式不认识，按无缓存处理：' + cachePath)
    return null
  }
  const entry = {
    profile: parsed.profile,
    etag: typeof parsed.etag === 'string' && parsed.etag !== '' ? parsed.etag : null,
    fetchedAt: typeof parsed.fetchedAt === 'string' && parsed.fetchedAt !== '' ? parsed.fetchedAt : null,
    cachePath
  }
  memoryCache.set(memoryKey, entry)
  return entry
}

/**
 * 写本地缓存（内存与磁盘各一份）。
 * @param {object} options {cacheDir, scene, profile, etag, fetchedAt, logger}。
 * @returns {string} 缓存文件路径；cacheDir 为空时返回空串。
 */
export function writeCachedProfile(options) {
  const settings = isPlainObject(options) ? options : {}
  const cacheDir = typeof settings.cacheDir === 'string' ? settings.cacheDir.trim() : ''
  const scene = normalizeSceneName(settings.scene)
  if (cacheDir === '') return ''
  const cachePath = profileCachePath(cacheDir, scene)
  const entry = {
    profile: settings.profile,
    etag: typeof settings.etag === 'string' && settings.etag !== '' ? settings.etag : null,
    fetchedAt: typeof settings.fetchedAt === 'string' ? settings.fetchedAt : null,
    cachePath
  }
  memoryCache.set(cacheDir + '::' + scene, entry)
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(
      cachePath,
      JSON.stringify({ schema: PROFILE_CACHE_SCHEMA, etag: entry.etag, fetchedAt: entry.fetchedAt, profile: entry.profile }, null, 2),
      'utf8'
    )
  } catch (cause) {
    warn(settings.logger, '本地 Profile 缓存写入失败（本次仍可继续，下次需要重新拉取）：' + cachePath + '，' + String(cause))
  }
  return cachePath
}

/**
 * 拉取场景 Profile（带 ETag 条件请求与离线回落）。
 *
 * @param {object} options 见 API.md 3.1 的字段表。
 * @returns {Promise<object>} Profile 对象；获取来源与缓存时刻挂在不可枚举属性上
 *   （source、fetchedAt、etag、stale、cachePath），不会被 JSON 序列化进 Profile 本体。
 */
export async function fetchProfile(options) {
  const settings = isPlainObject(options) ? options : {}
  const scene = normalizeSceneName(settings.scene)
  const cacheDir = typeof settings.cacheDir === 'string' ? settings.cacheDir.trim() : ''
  const cepBaseUrl = typeof settings.cepBaseUrl === 'string' ? settings.cepBaseUrl.trim().replace(/\/+$/, '') : ''
  const fetchImpl = typeof settings.fetchImpl === 'function' ? settings.fetchImpl : globalThis.fetch
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const logger = settings.logger

  if (cepBaseUrl === '') {
    throw new TypeError('fetchProfile 需要 cepBaseUrl（CEP 服务地址，不含路径）。')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchProfile 需要一个可用的 fetch 实现：当前运行环境没有全局 fetch，也没有注入 fetchImpl。')
  }

  const cached = readCachedProfile({ cacheDir, scene, logger })
  const suppliedEtag = typeof settings.etag === 'string' && settings.etag !== '' ? settings.etag : null
  const conditionalEtag = suppliedEtag !== null ? suppliedEtag : cached === null ? null : cached.etag

  const headers = { accept: 'application/json' }
  if (typeof settings.principal === 'string' && settings.principal.trim() !== '') {
    headers['X-CEP-Principal'] = settings.principal.trim()
  }
  if (Array.isArray(settings.scopes) && settings.scopes.length > 0) {
    headers['X-CEP-Scopes'] = settings.scopes.filter((item) => typeof item === 'string').join(',')
  }
  if (conditionalEtag !== null) headers['If-None-Match'] = conditionalEtag

  const url = cepBaseUrl + PROFILE_PATH_PREFIX + encodeURIComponent(scene)
  let response
  try {
    response = await fetchImpl(url, { method: 'GET', headers })
  } catch (cause) {
    return offlineFallback({
      scene,
      cacheDir,
      cached,
      logger,
      cause,
      now
    })
  }

  const status = isPlainObject(response) && Number.isFinite(response.status) ? response.status : 0
  const fetchedAt = new Date(now()).toISOString()

  if (status === 304) {
    if (cached === null) {
      throw new ProfileUnavailableError(
        'CEP 对场景 ' + JSON.stringify(scene) + ' 返回 304（未变更），但本地没有可用缓存：' +
          '条件请求的前提是本地有一份与服务端 ETag 对应的缓存，缺失时无法继续。' +
          '请清理本地缓存目录后重试，或检查 cacheDir 是否被误删。'
      )
    }
    return decorate(cached.profile, {
      source: 'revalidated',
      fetchedAt: cached.fetchedAt === null ? fetchedAt : cached.fetchedAt,
      etag: cached.etag,
      stale: false,
      cachePath: cached.cachePath
    })
  }

  if (status >= 500) {
    return offlineFallback({
      scene,
      cacheDir,
      cached,
      logger,
      cause: new Error('服务端返回 ' + String(status)),
      now
    })
  }

  if (status !== 200) {
    const detail = await readErrorBody(response)
    throw new CepApiError({
      status,
      message:
        'CEP 拒绝为场景 ' + JSON.stringify(scene) + ' 下发 Profile（HTTP ' + String(status) + '）：' +
        detail + '。' +
        '这是配置或授权问题，不是「连不上」——用旧缓存继续跑等于拿过期口径冒充当前口径。',
      allowContinue: false,
      details: { scene, detail }
    })
  }

  let body
  try {
    body = await readJsonBody(response)
  } catch (cause) {
    throw new CepApiError({
      status,
      message: 'CEP 返回的 Profile 不是合法 JSON（场景 ' + JSON.stringify(scene) + '）：' + String(cause) + '。',
      allowContinue: false,
      details: { scene }
    })
  }

  const profile = isPlainObject(body) && isPlainObject(body.profile) ? body.profile : body
  validateProfile(profile, scene)

  const etag = readHeader(response, 'etag')
  const cachePath = writeCachedProfile({
    cacheDir,
    scene,
    profile,
    etag,
    fetchedAt,
    logger
  })
  return decorate(profile, { source: 'network', fetchedAt, etag, stale: false, cachePath })
}

/**
 * 离线回落：有缓存就带告警用缓存，没缓存就抛 ProfileUnavailableError。
 * @param {object} input {scene, cached, logger, cause, now}。
 * @returns {object} 缓存里的 Profile。
 */
function offlineFallback(input) {
  const reason = input.cause === undefined || input.cause === null ? '未知原因' : String(input.cause)
  const cached = input.cached
  if (cached === null) {
    throw new ProfileUnavailableError(
      'CEP 不可达且本地没有场景 ' + JSON.stringify(input.scene) + ' 的 Profile 缓存（原因：' + reason + '）：' +
        '没有配置就无法启动，这里不能凭默认值凑一份。' +
        '请先恢复 CEP 连接完成一次挂载，把 Profile 落到缓存目录，之后再断网也能用缓存启动。',
      input.cause
    )
  }
  const cachedAt = cached.fetchedAt === null ? '未知' : cached.fetchedAt
  warn(
    input.logger,
    'CEP 不可达（原因：' + reason + '），已回落本地缓存：场景=' + input.scene + '，缓存时刻=' + cachedAt + '。' +
      '这份配置不是最新口径，恢复连接后需要重新挂载。'
  )
  return decorate(cached.profile, {
    source: 'offline_cache',
    fetchedAt: cached.fetchedAt,
    etag: cached.etag,
    stale: true,
    cachePath: cached.cachePath
  })
}

/**
 * 校验 Profile 的基本形态与版本。
 * @param {unknown} profile Profile 对象。
 * @param {string} scene 场景名（错误信息用）。
 * @returns {void}
 * @throws {ProfileSchemaError} 形态或版本不认识时抛出。
 */
export function validateProfile(profile, scene) {
  if (isPlainObject(profile) === false) {
    throw new ProfileSchemaError(
      'CEP 下发的场景 ' + JSON.stringify(scene) + ' Profile 不是对象：' +
        '收到 ' + (profile === null ? 'null' : typeof profile) + '，字段语义无从解释。'
    )
  }
  const version = profile.schema_version
  if (SUPPORTED_PROFILE_SCHEMA_VERSIONS.includes(version) === false) {
    throw new ProfileSchemaError(
      '场景 ' + JSON.stringify(scene) + ' 的 Profile schema_version 不认识：收到 ' +
        JSON.stringify(version === undefined ? null : version) + '，本运行时支持 ' +
        SUPPORTED_PROFILE_SCHEMA_VERSIONS.join('、') + '。' +
        '版本不认识就拒绝启动：字段都还在、含义已经变了，照旧解释会得到一份读得通但算错的配置。',
      { scene, schemaVersion: version }
    )
  }

  // 三个「必须是数组」的字段。改造前这段校验分散在各宿主里，下沉到 SDK 后
  // 由这里统一把关——理由：它们是遍历类字段，不是数组就会在挂载期静默跳过
  // （for...of 对对象抛错、对 undefined 静默不循环），表现为「工具一个都没有」
  // 而没有任何报错。宁可启动时拒绝，也不要带着空工具集跑起来。
  for (const key of PROFILE_ARRAY_FIELDS) {
    const value = profile[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value) === false) {
      throw new ProfileSchemaError(
        '场景 ' + JSON.stringify(scene) + ' 的 Profile 字段 ' + key + ' 必须是数组：' +
          '收到 ' + typeof value + '。该字段按数组遍历，类型不对会让整段配置被静默跳过。',
        { scene, field: key }
      )
    }
  }
}

/**
 * 把获取来源与缓存时刻挂到 Profile 上（不可枚举，不污染 Profile 本体）。
 *
 * 返回浅拷贝而不是改原对象：缓存里那份 Profile 会被下一次调用复用，直接挂元信息
 * 会让上一次调用者手里的对象悄悄变样（第一次拿到的 source 会被第二次改写成
 * revalidated）。这种串味只在缓存命中时出现，最难查。
 * @param {object} profile Profile 对象。
 * @param {object} meta {source, fetchedAt, etag, stale, cachePath}。
 * @returns {object} 带元信息的新对象。
 */
function decorate(profile, meta) {
  const decorated = { ...profile }
  for (const key of Object.keys(meta)) {
    try {
      Object.defineProperty(decorated, key, {
        value: meta[key],
        enumerable: false,
        writable: false,
        configurable: true
      })
    } catch {
      // 冻结对象等极端情形下挂不上元信息不影响 Profile 本体可用性。
    }
  }
  return decorated
}

/**
 * 读响应头（大小写不敏感）。
 * @param {object} response fetch 响应。
 * @param {string} name 头名（小写）。
 * @returns {string|null} 头值。
 */
function readHeader(response, name) {
  if (isPlainObject(response) === false) return null
  const headers = response.headers
  if (headers === undefined || headers === null) return null
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' && value !== '' ? value : null
  }
  if (isPlainObject(headers)) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name && typeof headers[key] === 'string') return headers[key]
    }
  }
  return null
}

/**
 * 读 JSON 响应体。
 * @param {object} response fetch 响应。
 * @returns {Promise<unknown>} 解析结果。
 */
async function readJsonBody(response) {
  if (typeof response.json === 'function') return response.json()
  if (typeof response.text === 'function') return JSON.parse(await response.text())
  throw new Error('响应对象既没有 json() 也没有 text()')
}

/**
 * 读错误响应体（最多 300 字符，避免把整页 HTML 塞进错误信息）。
 * @param {object} response fetch 响应。
 * @returns {Promise<string>} 文本摘要。
 */
async function readErrorBody(response) {
  if (typeof response.text !== 'function') return '（无正文）'
  try {
    const text = await response.text()
    return typeof text === 'string' && text.trim() !== '' ? text.slice(0, 300) : '（无正文）'
  } catch {
    return '（正文读取失败）'
  }
}

/**
 * 统一的告警出口：没有 logger 时保持静默，不擅自写 stdout。
 * @param {unknown} logger 日志门面。
 * @param {string} text 告警文本。
 * @returns {void}
 */
function warn(logger, text) {
  if (isPlainObject(logger) && typeof logger.warn === 'function') logger.warn(text)
}
