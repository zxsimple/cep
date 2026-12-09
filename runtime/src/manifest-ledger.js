/**
 * 本地账本（manifest-ledger）：运行时自持执行之后，审计事实改为「本地先落盘、
 * 之后批量回传」。
 *
 * 【为什么账本必须留在本地】
 * 改造前每轮组装都在 CEP 进程里发生，账本自然由服务端写。改造后组装发生在运行时
 * 本地，如果账本仍然只在 CEP 侧，那么「CEP 不可达时运行时继续工作」这条核心收益
 * 就同时丢掉了审计——离线期间发生过的每一次组装都会凭空消失。
 * 因此顺序反过来：先在本地落一行不可变事实，再择机批量回传。断网只会让回传延后，
 * 不会让事实丢失。
 *
 * 【三条硬约束】
 *   1. 字段与线上 Manifest schema 逐字段一致（manifest_id / bundle_id /
 *      spec_version / profile / principal_ref / resolved_by / preloaded /
 *      tools_supplied / decisions / conflicts / dropped / budget_declared /
 *      runtime_usage / latency_ms / outcome / error / hash / ts），
 *      这样回传时服务端不需要任何适配，本地文件也能用同一套读取器解析。
 *   2. 落盘位置与服务端同构：<CEP_HOME>/manifests/YYYY-MM-DD/<manifest_id>.jsonl。
 *      日期取记录自身 ts 在 Asia/Shanghai 下的日期，而不是写盘当天——补录历史时
 *      「文件在哪个目录」与「记录发生在哪一天」必须一致，否则按日检索会漏。
 *   3. 幂等靠 manifest_id：回传超时、进程重启都会导致同一批重传，服务端按标识
 *      去重并回 skipped，本地据此把队列项清掉即可，绝不会在账本里造出两份
 *      内容相同的主记录。
 *
 * 【重试边界】
 * 单条记录最多重试 3 次，之后停止重试并往 stderr 打告警。停止重试不等于丢数据：
 * 本地 JSONL 已经落盘，重放只需人工或下个进程重新入队。反过来，无限重试会让
 * 一个永久性 4xx（例如主体不在回写白名单）把队列撑爆。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { resolveCepHome } from './profile-client.js'

/** Crockford Base32 字符表（去掉 I、L、O、U 四个易混淆字符），与服务端一致。 */
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** ULID 的字符长度：10 位毫秒时间戳加 16 位随机段。 */
const ULID_LENGTH = 26

/** 时间戳段长度。 */
const ULID_TIME_LENGTH = 10

/** 随机段长度。 */
const ULID_RANDOM_LENGTH = 16

/** 随机段位宽（80 位）。 */
const ULID_RANDOM_BITS = 80n

/** 48 位时间戳掩码。 */
const ULID_TIME_MASK = (1n << 48n) - 1n

/** outcome 的固定词表，与服务端 OUTCOMES 一致。 */
export const OUTCOMES = Object.freeze(['success', 'degraded', 'blocked'])

/** 单批最多回传的条数，与服务端 ManifestBatchBody 的上限一致。 */
export const MAX_BATCH_RECORDS = 100

/** 单条记录最多重试次数，超出后停投并告警。 */
export const MAX_RETRY_ATTEMPTS = 3

/** 摘要计算时排除的字段（与服务端 _DIGEST_EXCLUDED_KEYS 一致）。 */
const DIGEST_EXCLUDED_KEYS = Object.freeze(['hash', 'ts'])

/** 进程内 ULID 单调状态。 */
const ulidState = { lastMs: -1, lastRandom: 0n }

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
 * 生成 ULID（26 字符，字典序即时间序）。
 *
 * 为什么自己实现而不是引依赖：运行时零第三方依赖是既定约束（file: 链接装进
 * profile，多一个包就多一处解析路径问题）。算法只有十几行，且服务端 core/ids.py
 * 用的是同一套规则，两侧标识可以直接比较排序。
 *
 * 单调性：同毫秒内不重新取随机数，而是把上一次的随机段加一，因此同一毫秒里
 * 连续生成的多条记录仍严格递增；系统时钟回拨时沿用上一次的时间戳继续递增。
 * @param {number} [nowMs] 可选时间源（毫秒），测试用。
 * @returns {string} ULID。
 */
export function newUlid(nowMs) {
  const ms = BigInt(Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now())) & ULID_TIME_MASK
  let timePart = ms
  let randomPart

  if (timePart > BigInt(ulidState.lastMs)) {
    ulidState.lastMs = Number(timePart)
    randomPart = BigInt('0x' + randomBytes(10).toString('hex')) & ((1n << ULID_RANDOM_BITS) - 1n)
    ulidState.lastRandom = randomPart
  } else {
    timePart = BigInt(ulidState.lastMs)
    randomPart = ulidState.lastRandom + 1n
    if (randomPart >= 1n << ULID_RANDOM_BITS) {
      ulidState.lastMs = Number(timePart + 1n)
      timePart = BigInt(ulidState.lastMs)
      randomPart = 0n
    }
    ulidState.lastRandom = randomPart
  }

  const text =
    encodeBase32(timePart, ULID_TIME_LENGTH) + encodeBase32(randomPart, ULID_RANDOM_LENGTH)
  // 长度断言只是防御：真出错时宁可抛在生成处，也不要写出一条 25 字符的脏标识。
  if (text.length !== ULID_LENGTH) {
    throw new Error('ULID 生成异常：长度应为 ' + String(ULID_LENGTH) + '，实际 ' + String(text.length))
  }
  return text
}

/**
 * 把毫秒时间戳渲染成账本用的 ISO 8601（+08:00，精确到微秒）。
 *
 * 为什么固定 +08:00：服务端 MANIFEST_TIMEZONE_NAME 是 Asia/Shanghai，日期分目录
 * 与时间戳必须共用同一时区，否则跨零点的记录会落到与自身时间戳不同的日期目录。
 * 上海自 1991 年起不用夏令时，固定偏移与真实时区完全等价，且不依赖宿主 tzdata。
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 形如 2026-12-08T10:40:20.524449+08:00。
 */
export function nowIsoShanghai(epochMs) {
  const value = Number.isFinite(epochMs) ? epochMs : Date.now()
  const shifted = new Date(value + 8 * 3600 * 1000)
  const iso = shifted.toISOString()
  // toISOString 固定为 yyyy-mm-ddThh:mm:ss.sssZ，取毫秒再补三个零即为微秒。
  return iso.slice(0, 19) + '.' + iso.slice(20, 23) + '000+08:00'
}

/**
 * 把记录里的时间戳换算成 +08:00 的日期（用于按日分目录）。
 * @param {string} ts 形如 2026-12-08T10:40:20.524449+08:00。
 * @returns {string} YYYY-MM-DD。
 */
function dayOf(ts) {
  return typeof ts === 'string' ? ts.slice(0, 10) : ''
}

/**
 * 数字的规范化序列化。
 *
 * 说明一处刻意保留的差异：服务端的摘要由 Python 的 json.dumps 计算，整数值的
 * float 会写成 0.0，而这里写成 0。两侧摘要因此可能在「耗时恰为整数」时不同。
 * 这不影响幂等与审计——服务端追加主记录时只校验字段形态，不重算摘要；本地文件
 * 与本地摘要始终自洽。真要逐字节对齐，需要引入一份 Python 浮点格式器，
 * 收益不抵复杂度。
 * @param {number} value 数字。
 * @returns {string} 序列化结果。
 */
function formatNumber(value) {
  if (!Number.isFinite(value)) return 'null'
  return String(value)
}

/**
 * 生成规范化 JSON（键排序、紧凑分隔、保留非 ASCII）。
 *
 * 与服务端 content_digest 的序列化参数对齐：sort_keys、separators 为逗号与冒号、
 * ensure_ascii 为 False。只有参数一致，同样的内容才会得到同一个摘要。
 * @param {unknown} value 任意 JSON 值。
 * @returns {string} 单行 JSON。
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return formatNumber(value)
  if (type === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  if (type === 'object') {
    const keys = Object.keys(value).sort()
    const parts = []
    for (const key of keys) {
      if (value[key] === undefined) continue
      parts.push(JSON.stringify(key) + ':' + canonicalJson(value[key]))
    }
    return '{' + parts.join(',') + '}'
  }
  return 'null'
}

/**
 * 计算记录内容摘要（覆盖除 hash 与 ts 之外的全部字段）。
 * @param {object} record 记录字典。
 * @returns {string} 形如 sha256:十六进制。
 */
export function contentDigest(record) {
  const stripped = {}
  for (const key of Object.keys(record)) {
    if (DIGEST_EXCLUDED_KEYS.includes(key)) continue
    stripped[key] = record[key]
  }
  return 'sha256:' + createHash('sha256').update(canonicalJson(stripped), 'utf8').digest('hex')
}

/**
 * 保留三位小数（与服务端 LatencyMs 的精度一致）。
 * @param {number} value 毫秒数。
 * @returns {number} 三位小数。
 */
function round3(value) {
  const number = Number.isFinite(value) ? value : 0
  return Math.round(number * 1000) / 1000
}

/**
 * 归一化工具约束：账本里的 constraints 必须是对象（服务端 ToolSupplied 如此声明）。
 * @param {unknown} constraints 原始约束。
 * @returns {object} 对象形态的约束。
 */
function constraintsObject(constraints) {
  if (constraints === null || typeof constraints !== 'object' || Array.isArray(constraints)) return {}
  return constraints
}

/**
 * 构造一条与线上 schema 对齐的账本记录。
 *
 * 参数:
 *   input.profile: 当前生效的 Profile（取 spec_version、budget、stable_sections）。
 *   input.scene: 场景名。
 *   input.principal: 主体引用。
 *   input.resolvedBy: user_explicit / agent_default / intent_rules 之一。
 *   input.tools: 本轮实际下发的工具清单（含 name、constraints、authz）。
 *   input.outcome: success / degraded / blocked。
 *   input.error: 拦截原因（非 success 时必填）。
 *   input.decisions: 决策留痕。
 *   input.latency: { resolve, route, build }，毫秒。
 *   input.manifestId / input.bundleId: 可选，测试注入固定标识。
 *   input.nowMs: 可选时间源。
 *
 * 返回:
 *   { ... } 可直接落盘与回传的记录。
 */
export function buildManifestRecord(input) {
  const source = input === null || input === undefined ? {} : input
  const profile = source.profile
  if (profile === null || typeof profile !== 'object') {
    throw new TypeError('构造账本记录需要 Profile：spec_version 与 budget 都取自它。')
  }

  const outcome = OUTCOMES.includes(source.outcome) ? source.outcome : 'success'
  const error = source.error === undefined ? null : source.error
  if (outcome !== 'success' && (error === null || typeof error !== 'object')) {
    throw new TypeError('非 success 的账本记录必须给出 error：否则事后无法回答「为什么被拦截」。')
  }

  const budget = profile.budget === null || typeof profile.budget !== 'object' ? {} : profile.budget
  const maxInput = Number.isFinite(budget.max_input) ? budget.max_input : null
  const outputReserve = Number.isFinite(budget.output_reserve) ? budget.output_reserve : null
  if (maxInput === null || outputReserve === null) {
    throw new TypeError(
      'Profile 缺少 budget.max_input 或 budget.output_reserve：账本记录的预算字段是必填项，' +
        '宁可不写也不要写一条自相矛盾的记录。'
    )
  }

  const nowMs = Number.isFinite(source.nowMs) ? source.nowMs : Date.now()
  const latency = source.latency === null || source.latency === undefined ? {} : source.latency
  const resolveMs = round3(latency.resolve)
  const routeMs = round3(latency.route)
  const buildMs = round3(latency.build)
  // total 取三项之和的三位小数：账本校验要求 total 不小于分项之和，直接取和
  // 可以避免四次独立取整带来的自相矛盾。
  const totalMs = round3(resolveMs + routeMs + buildMs)

  const preloaded = []
  const sections = Array.isArray(profile.stable_sections) ? profile.stable_sections : []
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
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
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    toolsSupplied.push({
      name,
      constraints: constraintsObject(tool.constraints),
      authz: tool.authz !== null && typeof tool.authz === 'object' ? tool.authz : {}
    })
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
    profile: typeof source.scene === 'string' && source.scene !== '' ? source.scene : String(profile.profile_name),
    principal_ref: typeof source.principal === 'string' && source.principal !== '' ? source.principal : 'unknown',
    resolved_by:
      source.resolvedBy === 'user_explicit' || source.resolvedBy === 'intent_rules'
        ? source.resolvedBy
        : 'agent_default',
    preloaded,
    tools_supplied: toolsSupplied,
    decisions: source.decisions !== null && typeof source.decisions === 'object' ? source.decisions : {},
    conflicts: [],
    dropped: [],
    budget_declared: {
      max_input: maxInput,
      output_reserve: outputReserve,
      degrade_order: Array.isArray(budget.degrade_order)
        ? budget.degrade_order.filter((item) => typeof item === 'string')
        : []
    },
    runtime_usage: null,
    latency_ms: { resolve: resolveMs, route: routeMs, build: buildMs, total: totalMs },
    outcome,
    error,
    hash: '',
    ts: nowIsoShanghai(nowMs)
  }
  record.hash = contentDigest(record)
  return record
}

/**
 * 把一批记录回传到 CEP（按 manifest_id 幂等）。
 *
 * 幂等由服务端保证：已存在的标识进 skipped 而不是报错，因此重传永远安全。
 * @param {object} transport createJsonTransport 实例。
 * @param {string} principal 回写主体（服务端只放行 RUNTIME_USAGE_WRITERS 与 sub: 前缀）。
 * @param {object[]} records 记录数组，1 到 100 条。
 * @returns {Promise<{appended: number, skipped: number, appendedIds: string[], skippedIds: string[]}>} 统计。
 */
export async function postManifestBatch(transport, principal, records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new TypeError('批量上报至少需要一条记录：空批会让服务端 422，白跑一次往返。')
  }
  if (records.length > MAX_BATCH_RECORDS) {
    throw new TypeError(
      '批量上报最多 ' + String(MAX_BATCH_RECORDS) + ' 条，当前 ' + String(records.length) + ' 条：请分批。'
    )
  }
  const response = await transport.request('POST', '/v1/manifests/batch', {
    headers: { 'X-CEP-Principal': principal },
    body: { records }
  })
  const payload = response.payload === undefined ? {} : response.payload
  return {
    appended: typeof payload.appended === 'number' ? payload.appended : 0,
    skipped: typeof payload.skipped === 'number' ? payload.skipped : 0,
    appendedIds: Array.isArray(payload.appendedIds) ? payload.appendedIds : [],
    skippedIds: Array.isArray(payload.skippedIds) ? payload.skippedIds : []
  }
}

/**
 * 创建本地账本。
 *
 * 参数:
 *   options.cepHome: 隔离 home；缺省按 CEP_HOME / DSH_HOME / 代码根推导。
 *   options.transport: 回传通道（可为 null，表示只落本地不回报）。
 *   options.principal: 回写主体。
 *   options.logger: 日志门面。
 *   options.now: 注入时钟（毫秒）。
 *   options.autoFlush: 是否自动定时回传，默认 true（测试传 false）。
 *   options.retryDelayMs: 失败后重排下一次回传的延迟，默认 2000。
 *   options.batchIntervalMs: 定时回传的周期，默认 15000。
 *   options.maxRetry: 单条最多重试次数，默认 3。
 *
 * 返回:
 *   { record, flush, pendingCount, close, root }。
 */
export function createManifestLedger(options) {
  const settings = options === null || options === undefined ? {} : options
  const root = join(resolveCepHome(settings.cepHome), 'manifests')
  const transport = settings.transport === undefined ? null : settings.transport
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

  /** 待回传队列：{ record, attempts }。 */
  let queue = []
  let retryTimer = null
  let intervalTimer = null
  let closed = false
  let inflight = null

  /**
   * 计算一条记录的落盘路径。
   * @param {object} record 账本记录。
   * @returns {string} 绝对路径。
   */
  function pathOf(record) {
    return join(root, dayOf(record.ts), record.manifest_id + '.jsonl')
  }

  /**
   * 安排一次延迟回传（失败后重试用）。
   * @returns {void}
   */
  function scheduleRetry() {
    if (!autoFlush || closed || retryTimer !== null || queue.length === 0) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      void flush().catch((error) => {
        logger.warn('账本重试回传异常：' + String(error))
      })
    }, retryDelayMs)
    if (typeof retryTimer.unref === 'function') retryTimer.unref()
  }

  /**
   * 落盘一行记录并入队。
   *
   * 落盘先于回传：本地文件是不可变事实，回传只是同步。顺序反过来时，一次断网
   * 就会让「已经发生过的事实」凭空消失。
   * @param {object} input buildManifestRecord 的入参。
   * @returns {{record: object, path: string}} 记录与落盘路径。
   */
  function record(input) {
    const nowMs = Number.isFinite(input === null || input === undefined ? undefined : input.nowMs)
      ? input.nowMs
      : now()
    const built = buildManifestRecord({ ...(input === null || input === undefined ? {} : input), nowMs })
    const target = pathOf(built)
    try {
      mkdirSync(join(root, dayOf(built.ts)), { recursive: true })
      appendFileSync(target, canonicalJson(built) + '\n', 'utf8')
    } catch (error) {
      // 落盘失败必须告警但不能打断分析：审计通道坏了不等于业务结论无效，
      // 但也不能当成没事发生。
      logger.warn('本地账本落盘失败（分析继续，审计缺口需人工补齐）：' + target + '，' + String(error))
    }
    queue.push({ record: built, attempts: 0 })
    if (transport !== null) scheduleRetry()
    return { record: built, path: target }
  }

  /**
   * 把队列里的一批记录回传。
   * @returns {Promise<{appended: number, skipped: number, pending: number, attempted: number, dropped: number}>} 结果。
   */
  async function flushOnce() {
    if (queue.length === 0) {
      return { appended: 0, skipped: 0, pending: 0, attempted: 0, dropped: 0 }
    }
    if (transport === null) {
      return { appended: 0, skipped: 0, pending: queue.length, attempted: 0, dropped: 0 }
    }

    const batch = queue.slice(0, MAX_BATCH_RECORDS)
    try {
      const result = await postManifestBatch(transport, principal, batch.map((item) => item.record))
      // skipped 同样算送达：服务端账本里已有同标识记录，说明这条事实已经存在。
      for (const item of batch) {
        const index = queue.indexOf(item)
        if (index >= 0) queue.splice(index, 1)
      }
      logger.info(
        '账本回传完成：新追加 ' + String(result.appended) +
          ' 条，幂等跳过 ' + String(result.skipped) +
          ' 条，队列剩余 ' + String(queue.length) + ' 条'
      )
      if (queue.length > 0) scheduleRetry()
      return {
        appended: result.appended,
        skipped: result.skipped,
        pending: queue.length,
        attempted: batch.length,
        dropped: 0
      }
    } catch (error) {
      let dropped = 0
      for (const item of batch) {
        item.attempts += 1
        if (item.attempts > maxRetry) {
          const index = queue.indexOf(item)
          if (index >= 0) queue.splice(index, 1)
          dropped += 1
          logger.warn(
            '账本记录上报重试 ' + String(maxRetry) + ' 次仍失败，已停止重试：' +
              item.record.manifest_id + '（本地文件已落盘：' + pathOf(item.record) + '）。' +
              '数据未丢失，CEP 恢复后可重新入队。'
          )
        }
      }
      if (dropped === 0) {
        logger.warn(
          '账本批量上报失败（本批 ' + String(batch.length) +
            ' 条，队列剩 ' + String(queue.length) + ' 条，稍后重试）：' + String(error)
        )
      }
      scheduleRetry()
      return {
        appended: 0,
        skipped: 0,
        pending: queue.length,
        attempted: batch.length,
        dropped
      }
    }
  }

  /**
   * 触发一次回传（并发调用共享同一次进行中的回传）。
   * @returns {Promise<object>} flushOnce 的结果。
   */
  function flush() {
    if (inflight !== null) return inflight
    inflight = flushOnce().finally(() => {
      inflight = null
    })
    return inflight
  }

  if (autoFlush && transport !== null) {
    intervalTimer = setInterval(() => {
      void flush().catch((error) => {
        logger.warn('账本定时回传异常：' + String(error))
      })
    }, batchIntervalMs)
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref()
  }

  return {
    record,
    flush,
    /** 队列剩余条数。 */
    pendingCount: () => queue.length,
    /** 账本根目录。 */
    get root() {
      return root
    },
    /**
     * 停掉定时器并做最后一次回传。
     * @returns {Promise<object>} 最后一次回传的结果。
     */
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
