/**
 * 本地台账（ledger）：把一轮的事实写成 CEP 能直接认的账本记录，先落盘再批量回传。
 *
 * 【为什么账本必须留在本地】
 * 运行时自持执行之后，CEP 不再参与每一轮。如果账本仍然只在 CEP 侧，那么
 * 「CEP 不可达时运行时继续工作」这条核心收益就同时丢掉了审计——离线期间发生过的
 * 每一次组装都会凭空消失。因此顺序反过来：先在本地落一行不可变事实，再择机回传。
 * 断网只会让回传延后，不会让事实丢失。
 *
 * 【字段名为什么必须与线上 Manifest 逐字段一致】
 * 否则服务端要为本地账本再写一套解析，那份解析迟早与线上漂移；两端写出的账本
 * 要能被同一个 reader 读。
 *
 * 【hash 为什么排除 ts 与 hash 自身】
 * 前者是落盘时刻，后者是摘要本身。把它们算进摘要会让同一份内容在不同时刻得到
 * 不同 hash，比对失去意义。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson, contentDigest } from './canonical.js'
import { isPlainObject } from './errors.js'

/** outcome 的固定词表，与服务端 Manifest 一致。 */
export const OUTCOMES = Object.freeze(['success', 'degraded', 'blocked'])

/** 单批最多回传的条数，与服务端批接口的上限一致。 */
export const MAX_BATCH_RECORDS = 100

/** 单条记录最多重试次数，超出后停投并告警。 */
export const MAX_RETRY_ATTEMPTS = 3

/** 摘要计算时排除的字段。 */
const DIGEST_EXCLUDED_KEYS = Object.freeze(['hash', 'ts'])

/** 账本时区固定偏移（Asia/Shanghai 自 1991 年起不用夏令时，固定偏移与真实时区等价）。 */
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000

/**
 * 把毫秒时间戳渲染成账本用的 ISO 8601（+08:00）。
 *
 * 精度取到微秒（D6）：账本是审计凭证，同一秒内两次组装如果时间戳相同，
 * 按时间排序就失去确定性。毫秒为零时不输出小数部分，避免把 2026-12-08T18:42:00
 * 写成 2026-12-08T18:42:00.000000——两种写法的字符串比较结果不同。
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 形如 2026-12-08T18:42:00+08:00 或 ...00.123000+08:00。
 */
export function shanghaiIso(epochMs) {
  const value = Number.isFinite(epochMs) ? epochMs : 0
  const iso = new Date(value + SHANGHAI_OFFSET_MS).toISOString()
  const base = iso.slice(0, 19)
  const millis = iso.slice(20, 23)
  const fraction = millis === '000' ? '' : '.' + millis + '000'
  return base + fraction + '+08:00'
}

/**
 * 保留三位小数（与服务端 LatencyMs 的精度一致）。
 * @param {unknown} value 毫秒数。
 * @returns {number} 三位小数。
 */
export function round3(value) {
  const number = Number.isFinite(value) ? value : 0
  return Math.round(number * 1000) / 1000
}

/**
 * 归一化工具约束：账本里的 constraints 必须是对象。
 * @param {unknown} constraints 原始约束。
 * @returns {object} 对象形态的约束。
 */
function constraintsObject(constraints) {
  return isPlainObject(constraints) ? constraints : {}
}

/**
 * 构造一条与线上 schema 对齐的账本记录。
 *
 * @param {unknown} input 见 API.md 3.6 的字段表。
 * @returns {object} 可直接落盘与回传的记录。
 */
export function buildLedgerRecord(input) {
  const source = isPlainObject(input) ? input : {}
  const profile = source.profile
  if (isPlainObject(profile) === false) {
    throw new TypeError(
      '构造账本记录需要 Profile：spec_version 与 budget 都取自它，凭空造一条记录等于伪造证据。'
    )
  }

  const outcome = source.outcome
  if (OUTCOMES.includes(outcome) === false) {
    throw new TypeError(
      '账本记录的 outcome 只能是 success、degraded、blocked 三者之一，收到 ' +
        JSON.stringify(outcome === undefined ? null : outcome) + '。' +
        '账本词表与服务端 Manifest 必须逐字段一致，多一个取值服务端就解析不了。'
    )
  }

  const error = source.error === undefined ? null : source.error
  if (outcome !== 'success' && isPlainObject(error) === false) {
    throw new TypeError(
      '非 success 的账本记录必须给出 error：否则事后无法回答「为什么被拦截」。'
    )
  }

  const budget = isPlainObject(profile.budget) ? profile.budget : null
  const maxInput = budget !== null && Number.isFinite(budget.max_input) ? budget.max_input : null
  const outputReserve = budget !== null && Number.isFinite(budget.output_reserve) ? budget.output_reserve : null
  if (maxInput === null || outputReserve === null) {
    throw new TypeError(
      'Profile 缺少 budget.max_input 或 budget.output_reserve：预算字段是账本必填项，' +
        '宁可不写也不要写一条自相矛盾的记录。'
    )
  }

  if (Number.isFinite(source.nowMs) === false) {
    throw new TypeError(
      '构造账本记录需要 nowMs（毫秒时间戳）：时间必须由调用方注入，' +
        '核心不读机器时钟，否则同一份输入会算出不同的 ts。'
    )
  }
  const nowMs = source.nowMs

  const latency = isPlainObject(source.latency) ? source.latency : {}
  const resolveMs = round3(latency.resolve)
  const routeMs = round3(latency.route)
  const buildMs = round3(latency.build)
  const totalMs = round3(resolveMs + routeMs + buildMs)

  const preloaded = []
  const sections = Array.isArray(profile.stable_sections) ? profile.stable_sections : []
  for (const section of sections) {
    if (isPlainObject(section) === false) continue
    const name = typeof section.section === 'string' ? section.section : ''
    if (name === '') continue
    preloaded.push({
      section: name,
      source: typeof section.source === 'string' && section.source !== '' ? section.source : null,
      reason: 'stable'
    })
  }

  const toolsSupplied = []
  const tools = Array.isArray(source.tools) ? source.tools : []
  for (const tool of tools) {
    if (isPlainObject(tool) === false) continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    toolsSupplied.push({
      name,
      constraints: constraintsObject(tool.constraints),
      authz: constraintsObject(tool.authz)
    })
  }

  const decisions = isPlainObject(source.decisions) ? { ...source.decisions } : {}
  if (isPlainObject(source.turns) === true) {
    decisions.turns = normalizeTurns(source.turns)
  }
  if (typeof source.runtimeLabel === 'string' && source.runtimeLabel.trim() !== '') {
    decisions.runtime = source.runtimeLabel.trim()
  }

  const record = {
    manifest_id:
      typeof source.manifestId === 'string' && source.manifestId !== ''
        ? source.manifestId
        : 'manifest_' + newUlid(nowMs),
    bundle_id:
      typeof source.bundleId === 'string' && source.bundleId !== ''
        ? source.bundleId
        : 'bundle_' + newUlid(nowMs),
    spec_version: typeof profile.spec_version === 'string' ? profile.spec_version : 'unknown',
    profile:
      typeof source.scene === 'string' && source.scene !== ''
        ? source.scene
        : typeof profile.profile_name === 'string'
          ? profile.profile_name
          : '',
    principal_ref:
      typeof source.principal === 'string' && source.principal !== '' ? source.principal : 'unknown',
    resolved_by:
      source.resolvedBy === 'user_explicit' || source.resolvedBy === 'intent_rules'
        ? source.resolvedBy
        : 'agent_default',
    preloaded,
    tools_supplied: toolsSupplied,
    decisions,
    conflicts: Array.isArray(source.conflicts) ? source.conflicts : [],
    dropped: Array.isArray(source.dropped) ? source.dropped : [],
    budget_declared: {
      max_input: maxInput,
      output_reserve: outputReserve,
      degrade_order: Array.isArray(budget.degrade_order)
        ? budget.degrade_order.filter((item) => typeof item === 'string')
        : []
    },
    runtime_usage: source.usage === undefined ? null : source.usage,
    latency_ms: { resolve: resolveMs, route: routeMs, build: buildMs, total: totalMs },
    outcome,
    error,
    hash: '',
    ts: shanghaiIso(nowMs)
  }

  record.hash = contentDigest(stripDigestKeys(record))
  return record
}

/**
 * 轮次统计归一化：线上字段是 messages、tool_calls、tool_results。
 * @param {object} turns 原始轮次统计（可能是驼峰写法）。
 * @returns {{messages: number, tool_calls: number, tool_results: number}} 归一化结果。
 */
function normalizeTurns(turns) {
  const messages = pickNumber(turns.messages)
  const toolCalls = pickNumber(
    turns.tool_calls === undefined ? turns.toolCalls : turns.tool_calls
  )
  const toolResults = pickNumber(
    turns.tool_results === undefined ? turns.toolResults : turns.tool_results
  )
  return { messages, tool_calls: toolCalls, tool_results: toolResults }
}

/**
 * 取一个有限的数字，缺失按 0。
 * @param {unknown} value 原始值。
 * @returns {number} 数字。
 */
function pickNumber(value) {
  return Number.isFinite(value) ? value : 0
}

/**
 * 去掉摘要计算时排除的键。
 * @param {object} record 账本记录。
 * @returns {object} 去掉 hash 与 ts 的新对象。
 */
function stripDigestKeys(record) {
  const stripped = {}
  for (const key of Object.keys(record)) {
    if (DIGEST_EXCLUDED_KEYS.includes(key)) continue
    stripped[key] = record[key]
  }
  return stripped
}

/**
 * 一个极简 ULID（26 字符，字典序即时间序）。
 *
 * 不引依赖是硬约束；标识只用于本地账本与回传，不属于契约用例范围（用例一律注入
 * manifestId 与 bundleId）。单调性靠同毫秒内随机段自增，保证同一毫秒内生成的
 * 多条记录仍严格递增。
 * @param {number} nowMs 毫秒时间戳。
 * @returns {string} 26 字符标识。
 */
let ulidLastMs = -1
let ulidLastRandom = 0n
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function newUlid(nowMs) {
  const ULID_RANDOM_BITS = 1n << 80n
  let timePart = BigInt(Math.floor(Number.isFinite(nowMs) ? nowMs : 0))
  let randomPart
  if (timePart > BigInt(ulidLastMs)) {
    ulidLastMs = Number(timePart)
    randomPart = randomBigInt80()
    ulidLastRandom = randomPart
  } else {
    timePart = BigInt(ulidLastMs)
    randomPart = ulidLastRandom + 1n
    if (randomPart >= ULID_RANDOM_BITS) {
      ulidLastMs += 1
      timePart = BigInt(ulidLastMs)
      randomPart = 0n
    }
    ulidLastRandom = randomPart
  }
  return encodeBase32(timePart, 10) + encodeBase32(randomPart, 16)
}

/**
 * 生成 80 位随机数（用 crypto 提供熵）。
 * @returns {bigint} 随机数。
 */
function randomBigInt80() {
  const bytes = randomBytes10()
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

/**
 * 取 10 字节随机数。
 * @returns {Uint8Array} 随机字节。
 */
function randomBytes10() {
  const buffer = new Uint8Array(10)
  const cryptoObject = globalThis.crypto
  if (cryptoObject !== undefined && typeof cryptoObject.getRandomValues === 'function') {
    cryptoObject.getRandomValues(buffer)
    return buffer
  }
  for (let index = 0; index < buffer.length; index += 1) {
    buffer[index] = Math.floor(Math.random() * 256)
  }
  return buffer
}

/**
 * 把整数编码成定长 Crockford Base32（高位在左）。
 * @param {bigint} value 待编码值。
 * @param {number} length 字符数。
 * @returns {string} 编码结果。
 */
function encodeBase32(value, length) {
  let remaining = value
  let text = ''
  for (let index = 0; index < length; index += 1) {
    text = CROCKFORD_BASE32[Number(remaining & 31n)] + text
    remaining >>= 5n
  }
  return text
}

/**
 * 把一条记录追加到本地 JSONL（按 ts 的日期分目录）。
 *
 * 落盘位置与服务端同构：<root>/YYYY-MM-DD/<manifest_id>.jsonl。
 * 日期取记录自身 ts 的日期而不是写盘当天——补录历史时「文件在哪个目录」与
 * 「记录发生在哪一天」必须一致，否则按日检索会漏。
 * @param {object} record 账本记录。
 * @param {object} options 选项，必须给 root（本地账本根目录）。
 * @returns {string} 落盘路径。
 */
export function writeLedgerLine(record, options) {
  if (isPlainObject(record) === false) {
    throw new TypeError('写账本需要记录对象：收到的是 ' + (record === null ? 'null' : typeof record) + '。')
  }
  const settings = isPlainObject(options) ? options : {}
  const root = typeof settings.root === 'string' && settings.root.trim() !== '' ? settings.root.trim() : ''
  if (root === '') {
    throw new TypeError(
      '写账本需要 options.root（本地账本根目录）：SDK 不猜落盘位置，' +
        '写错位置等于审计事实丢失且没人发现。'
    )
  }
  const day = typeof record.ts === 'string' ? record.ts.slice(0, 10) : ''
  const manifestId = typeof record.manifest_id === 'string' ? record.manifest_id : ''
  if (day === '' || manifestId === '') {
    throw new TypeError('写账本需要记录里的 ts 与 manifest_id：缺任一项都无法定位落盘文件。')
  }
  const directory = join(root, day)
  mkdirSync(directory, { recursive: true })
  const target = join(directory, manifestId + '.jsonl')
  appendFileSync(target, canonicalJson(record) + '\n', 'utf8')
  return target
}

/**
 * 把一批记录回传（按 manifest_id 幂等）。
 * @param {Function} upload 适配器提供的上传函数，签名 (records, principal) 返回 {appended, skipped}。
 * @param {string} principal 回写主体。
 * @param {object[]} records 记录数组，1 到 100 条。
 * @returns {Promise<{appended: number, skipped: number}>} 统计。
 */
export async function postLedgerBatch(upload, principal, records) {
  if (typeof upload !== 'function') {
    throw new TypeError('批量上报需要一个上传函数（适配器提供），当前不是函数。')
  }
  if (Array.isArray(records) === false || records.length === 0) {
    throw new TypeError('批量上报至少需要一条记录：空批会让服务端返回 422，白跑一次往返。')
  }
  if (records.length > MAX_BATCH_RECORDS) {
    throw new TypeError(
      '批量上报最多 ' + String(MAX_BATCH_RECORDS) + ' 条，当前 ' + String(records.length) + ' 条：请分批。'
    )
  }
  const result = await upload(records, principal)
  const payload = isPlainObject(result) ? result : {}
  return {
    appended: Number.isFinite(payload.appended) ? payload.appended : 0,
    skipped: Number.isFinite(payload.skipped) ? payload.skipped : 0
  }
}

/**
 * 创建本地账本。
 *
 * @param {object} options {root, upload, principal, logger, now, autoFlush,
 *   batchIntervalMs, retryDelayMs, maxRetry}。
 * @returns {object} {record, flush, pendingCount, root, close}。
 */
export function createLedger(options) {
  const settings = isPlainObject(options) ? options : {}
  const root = typeof settings.root === 'string' ? settings.root : ''
  if (root.trim() === '') {
    throw new TypeError('创建本地账本需要 root（账本根目录）：SDK 不猜落盘位置。')
  }
  const upload = typeof settings.upload === 'function' ? settings.upload : null
  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal.trim()
      : 'unknown'
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const autoFlush = settings.autoFlush !== false
  const retryDelayMs = Number.isFinite(settings.retryDelayMs) && settings.retryDelayMs >= 0
    ? settings.retryDelayMs
    : 2000
  const batchIntervalMs = Number.isFinite(settings.batchIntervalMs) && settings.batchIntervalMs > 0
    ? settings.batchIntervalMs
    : 15000
  const maxRetry = Number.isFinite(settings.maxRetry) && settings.maxRetry > 0
    ? Math.floor(settings.maxRetry)
    : MAX_RETRY_ATTEMPTS
  const logger = isPlainObject(settings.logger) ? settings.logger : null
  const warn = (text) => {
    if (logger !== null && typeof logger.warn === 'function') logger.warn(text)
  }
  const info = (text) => {
    if (logger !== null && typeof logger.info === 'function') logger.info(text)
  }

  const queue = []
  let retryTimer = null
  let intervalTimer = null
  let closed = false
  let inflight = null

  const record = (input) => {
    const source = isPlainObject(input) ? input : {}
    const nowMs = Number.isFinite(source.nowMs) ? source.nowMs : now()
    const built = buildLedgerRecord({ ...source, nowMs })
    let target = ''
    try {
      target = writeLedgerLine(built, { root })
    } catch (cause) {
      warn(
        '本地账本落盘失败（分析继续，审计缺口需人工补齐）：' + root + '，' + String(cause)
      )
    }
    queue.push({ record: built, attempts: 0, path: target })
    if (upload !== null && autoFlush) scheduleRetry()
    return { record: built, path: target }
  }

  const scheduleRetry = () => {
    if (closed || retryTimer !== null || queue.length === 0) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      flush().catch((error) => warn('账本重试回传异常：' + String(error)))
    }, retryDelayMs)
    if (typeof retryTimer.unref === 'function') retryTimer.unref()
  }

  const flushOnce = async () => {
    if (queue.length === 0) {
      return { appended: 0, skipped: 0, pending: 0, attempted: 0, dropped: 0 }
    }
    if (upload === null) {
      return { appended: 0, skipped: 0, pending: queue.length, attempted: 0, dropped: 0 }
    }
    const batch = queue.slice(0, MAX_BATCH_RECORDS)
    try {
      const result = await postLedgerBatch(upload, principal, batch.map((item) => item.record))
      for (const item of batch) {
        const index = queue.indexOf(item)
        if (index >= 0) queue.splice(index, 1)
      }
      info(
        '账本回传完成：新追加 ' + String(result.appended) +
          ' 条，幂等跳过 ' + String(result.skipped) + ' 条，队列剩余 ' + String(queue.length) + ' 条'
      )
      if (queue.length > 0) scheduleRetry()
      return {
        appended: result.appended,
        skipped: result.skipped,
        pending: queue.length,
        attempted: batch.length,
        dropped: 0
      }
    } catch (cause) {
      let dropped = 0
      for (const item of batch) {
        item.attempts += 1
        if (item.attempts > maxRetry) {
          const index = queue.indexOf(item)
          if (index >= 0) queue.splice(index, 1)
          dropped += 1
          warn(
            '账本记录上报重试 ' + String(maxRetry) + ' 次仍失败，已停止重试：' + item.record.manifest_id +
              '（本地文件已落盘：' + item.path + '）。数据未丢失，CEP 恢复后可重新入队。'
          )
        }
      }
      if (dropped === 0) {
        warn(
          '账本批量上报失败（本批 ' + String(batch.length) + ' 条，队列剩 ' + String(queue.length) +
            ' 条，稍后重试）：' + String(cause)
        )
      }
      if (autoFlush) scheduleRetry()
      return {
        appended: 0,
        skipped: 0,
        pending: queue.length,
        attempted: batch.length,
        dropped
      }
    }
  }

  const flush = () => {
    if (inflight !== null) return inflight
    inflight = flushOnce().finally(() => {
      inflight = null
    })
    return inflight
  }

  if (autoFlush && upload !== null) {
    intervalTimer = setInterval(() => {
      flush().catch((error) => warn('账本定时回传异常：' + String(error)))
    }, batchIntervalMs)
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref()
  }

  return {
    record,
    flush,
    pendingCount: () => queue.length,
    get root() {
      return root
    },
    async close() {
      closed = true
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      if (intervalTimer !== null) {
        clearInterval(intervalTimer)
        intervalTimer = null
      }
      return flush()
    }
  }
}
