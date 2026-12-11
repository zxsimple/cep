/**
 * 解耦自检（decoupled）：用证据断言「挂载之后不再回源问上下文」。
 *
 * 【为什么不能靠自我声明】
 * 代码里没有第二次调用，并不能证明运行时不会在某条分支上偷偷回源。因此四条断言
 * 全部指向可核对的事实：挂载状态、Profile 的口径摘要、Profile 客户端的请求留痕、
 * 已挂载工具的约束。第 3 条最关键——它读的是请求日志，不是「当前代码里有没有调用」。
 *
 * 【为什么自检本身不抛错】
 * 自检的职责是「报告」，不是「阻止」。它一旦成为故障源，最需要证据的时候恰恰拿不到
 * 证据。因此未挂载时四项均 ok=false、detail 统一为「尚未挂载」，而不是抛错。
 *
 * 【为什么读取形状要宽容】
 * 两个宿主的运行时对象结构不同（一个叫 mountState、一个叫 mount；请求留痕可能挂在
 * profileClient 上，也可能直接挂在运行时上）。自检读的是它们的共同语义，因此这里
 * 接受几种等价形状，而不是要求适配器改自己的数据结构。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { isPlainObject } from './errors.js'

/** 尚未挂载时的统一 detail。 */
const NOT_MOUNTED = '尚未挂载'

/** 四项检查的名字，顺序是契约的一部分。 */
export const DECOUPLED_CHECK_NAMES = Object.freeze([
  'mounted',
  'spec_hash_present',
  'no_context_refetch_after_mount',
  'constraints_localized'
])

/**
 * 运行解耦自检。
 *
 * @param {unknown} runtime 运行时对象。接受的形状（任一即可）：
 *   - { mountState: { profile, mountCompletedAt }, profileClient: { requestLog } }
 *   - { mount: { profile, mountedAt }, requestLog }
 *   - { mounted: true, profile, mountCompletedAt, requests }
 *   requestLog 的每一项含 at（毫秒时间戳或 ISO 字符串）。
 * @returns {{decoupled: boolean, checks: Array<{name: string, ok: boolean, detail: string}>, requestCount: number}} 自检报告。
 */
export function checkDecoupled(runtime) {
  const source = isPlainObject(runtime) ? runtime : {}
  const mount = resolveMount(source)
  const requestLog = resolveRequestLog(source)
  const checks = []

  const completedAt = mount === null ? null : mount.completedAt
  checks.push({
    name: 'mounted',
    ok: mount !== null,
    detail: mount === null ? NOT_MOUNTED : '挂载于 ' + isoText(completedAt)
  })

  const specHash = mount === null || typeof mount.profile.spec_hash !== 'string'
    ? ''
    : mount.profile.spec_hash
  checks.push({
    name: 'spec_hash_present',
    ok: mount !== null && specHash.trim() !== '',
    detail: mount === null ? NOT_MOUNTED : specHash
  })

  const afterMount = mount === null
    ? requestLog
    : requestLog.filter((entry) => timeOf(entry) > completedAt)
  checks.push({
    name: 'no_context_refetch_after_mount',
    ok: mount !== null && afterMount.length === 0,
    detail: mount === null
      ? NOT_MOUNTED
      : '挂载后新增上下文请求 ' + String(afterMount.length) + ' 次（允许 0 次）'
  })

  const emptyConstraintTools = []
  if (mount !== null) {
    const tools = Array.isArray(mount.profile.tools) ? mount.profile.tools : []
    for (const tool of tools) {
      if (isPlainObject(tool) === false) continue
      const constraints = tool.constraints
      const localized = isPlainObject(constraints) && Object.keys(constraints).length > 0
      if (localized === false) emptyConstraintTools.push(String(tool.name === undefined ? '' : tool.name))
    }
  }
  checks.push({
    name: 'constraints_localized',
    ok: mount !== null && emptyConstraintTools.length === 0,
    detail: mount === null
      ? NOT_MOUNTED
      : emptyConstraintTools.length === 0
        ? '全部工具的约束已随 Profile 下发'
        : '约束为空的工具：' + emptyConstraintTools.join('、')
  })

  return {
    decoupled: checks.every((check) => check.ok),
    checks,
    requestCount: requestLog.length
  }
}

/**
 * 从运行时对象里解析挂载状态。
 * @param {object} runtime 运行时对象。
 * @returns {{profile: object, completedAt: number}|null} 挂载状态。
 */
function resolveMount(runtime) {
  for (const key of ['mountState', 'mount', 'activeMount']) {
    const candidate = runtime[key]
    if (isPlainObject(candidate) && isPlainObject(candidate.profile)) {
      return {
        profile: candidate.profile,
        completedAt: pickTime(
          candidate.mountCompletedAt === undefined ? candidate.mountedAt : candidate.mountCompletedAt
        )
      }
    }
  }
  if (isPlainObject(runtime.profile) && runtime.mounted !== false) {
    const declared = pickTime(
      runtime.mountCompletedAt === undefined ? runtime.mountedAt : runtime.mountCompletedAt
    )
    if (declared !== null) return { profile: runtime.profile, completedAt: declared }
  }
  return null
}

/**
 * 从运行时对象里解析 Profile 请求留痕。
 * @param {object} runtime 运行时对象。
 * @returns {object[]} 请求留痕数组。
 */
function resolveRequestLog(runtime) {
  if (Array.isArray(runtime.requestLog)) return runtime.requestLog.filter(isPlainObject)
  if (Array.isArray(runtime.requests)) return runtime.requests.filter(isPlainObject)
  if (isPlainObject(runtime.profileClient) && Array.isArray(runtime.profileClient.requestLog)) {
    return runtime.profileClient.requestLog.filter(isPlainObject)
  }
  return []
}

/**
 * 把时间戳（毫秒数或 ISO 字符串）归一化成毫秒数；无法解析时返回 0。
 * @param {unknown} value 时间戳。
 * @returns {number} 毫秒数。
 */
function pickTime(value) {
  const parsed = timeOf({ at: value })
  return parsed
}

/**
 * 取一条留痕的时间。
 * @param {object} entry 留痕项。
 * @returns {number} 毫秒数（无法解析按 0）。
 */
function timeOf(entry) {
  if (isPlainObject(entry) === false) return 0
  const raw = entry.at === undefined ? entry.time : entry.at
  if (Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/**
 * 把毫秒时间戳渲染成可张贴的 ISO 文本。
 * @param {number|null} epochMs 毫秒时间戳。
 * @returns {string} ISO 文本。
 */
function isoText(epochMs) {
  if (Number.isFinite(epochMs) === false) return '未知时刻'
  return new Date(epochMs).toISOString()
}
