/**
 * 本地账本（ledger）：把 SDK 的落盘与回传能力接到本运行时的传输通道上。
 *
 * 【为什么这里只剩接线】
 * 记录字段、摘要算法、按日分目录、幂等重试、关停前最后一次回传，全部在 SDK 的
 * createLedger 里。留在本文件的是两件 SDK 不知道的事：
 * 1. 回传走哪条通道：本运行时的传输是 cep-client.js 的 createJsonTransport，它负责鉴权头、
 * 超时与错误分类；SDK 只要求一个 upload(records, principal) 函数。
 * 2. 标识怎么生成：注入消息里的 manifest_id 与账本里的必须是同一个，因此标识要由适配器在
 * 「渲染回合段之前」生成并同时交给账本。SDK 在未注入标识时会自己生成一个，但那个标识
 * 无法回填到已经渲染好的文本里。
 *
 * 【为什么 ULID 留在这里】
 * 账本按 manifest_id 幂等，标识必须在同一毫秒内严格递增（否则同一毫秒内的两条记录排序
 * 不确定）。这段单调状态是进程级的，与「写哪个目录」无关，属于适配器的生成策略。
 * 算法与服务端 core/ids.py 一致，两侧标识可直接比较排序。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { resolveCepHome } from './profile.js'
import { createLedger, postLedgerBatch } from './sdk.js'

/** Crockford Base32 字符表（去掉 I、L、O、U 四个易混淆字符），与服务端一致。 */
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** ULID 长度：10 位毫秒时间戳加 16 位随机段。 */
const ULID_LENGTH = 26

/** 时间戳段长度。 */
const ULID_TIME_LENGTH = 10

/** 随机段长度。 */
const ULID_RANDOM_LENGTH = 16

/** 随机段位宽（80 位）。 */
const ULID_RANDOM_BITS = 80n

/** 48 位时间戳掩码。 */
const ULID_TIME_MASK = (1n << 48n) - 1n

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
 * 为什么不引依赖：运行时零第三方依赖是既定约束（file: 链接装进 profile，多一个包就多
 * 一处解析路径问题）。单调性：同毫秒内不重新取随机数，而是把上一次的随机段加一，因此同
 * 一毫秒里连续生成的多条记录仍严格递增；系统时钟回拨时沿用上一次的时间戳继续递增。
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
 * 把一批记录回传到 CEP（按 manifest_id 幂等）。
 *
 * 幂等由服务端保证：已存在的标识进 skipped 而不是报错，因此重传永远安全。这一层只做
 * 一件事：把「怎么发」翻译成 SDK 的上传函数形状，并把服务端回的标识清单取回来——
 * 排障时「哪几条被当成重复」比「跳过了几条」更有用。
 * @param {object} transport createJsonTransport 实例。
 * @param {string} principal 回写主体。
 * @param {object[]} records 记录数组，1 到 100 条。
 * @returns {Promise<{appended: number, skipped: number, appendedIds: string[], skippedIds: string[]}>} 统计。
 */
export async function postManifestBatch(transport, principal, records) {
  let payload = {}
  const upload = async (batch, who) => {
    const response = await transport.request('POST', '/v1/manifests/batch', {
      headers: { 'X-CEP-Principal': who },
      body: { records: batch }
    })
    payload = response.payload === undefined || response.payload === null ? {} : response.payload
    return payload
  }
  const result = await postLedgerBatch(upload, principal, records)
  return {
    appended: result.appended,
    skipped: result.skipped,
    appendedIds: Array.isArray(payload.appendedIds) ? payload.appendedIds : [],
    skippedIds: Array.isArray(payload.skippedIds) ? payload.skippedIds : []
  }
}

/**
 * 创建本地账本。
 *
 * 参数:
 * options.cepHome: 隔离 home（账本写在 cepHome 下的 manifests 目录）。
 * options.transport: 回传通道（可为 null，表示只落本地不回报）。
 * options.principal: 回写主体。
 * options.logger: 日志门面。
 * options.now: 注入时钟（毫秒）。
 * options.autoFlush: 是否自动定时回传，默认 true（测试传 false）。
 * options.retryDelayMs: 失败后重排下一次回传的延迟，默认 2000。
 * options.batchIntervalMs: 定时回传的周期，默认 15000。
 *
 * 返回:
 * { record, flush, pendingCount, close, root }（SDK 的账本实例，语义与改造前一致）。
 * @param {object} options 见上。
 * @returns {object} 账本实例。
 */
export function createManifestLedger(options) {
  const settings = options === null || options === undefined ? {} : options
  const root = join(resolveCepHome(settings.cepHome), 'manifests')
  const transport = settings.transport === undefined ? null : settings.transport
  const principal =
    typeof settings.principal === 'string' && settings.principal.trim() !== ''
      ? settings.principal.trim()
      : 'unknown'
  const upload =
    transport === null || transport === undefined
      ? null
      : async (records, who) => {
          const response = await transport.request('POST', '/v1/manifests/batch', {
            headers: { 'X-CEP-Principal': who },
            body: { records }
          })
          return response.payload === undefined || response.payload === null ? {} : response.payload
        }
  return createLedger({
    root,
    upload,
    principal,
    logger: settings.logger,
    now: settings.now,
    autoFlush: settings.autoFlush,
    retryDelayMs: settings.retryDelayMs,
    batchIntervalMs: settings.batchIntervalMs,
    maxRetry: settings.maxRetry
  })
}
