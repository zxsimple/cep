/**
 * 本地账本（manifest-ledger）：把每一轮的事实写成 CEP 能直接认的 JSONL。
 *
 * 字段顺序、预算、工具摘要、hash 算法与 ts 的微秒精度（DECISIONS D6）全在 SDK 的
 * buildLedgerRecord 里。本模块只补两件宿主侧的事：
 *   1. 把宿主自己的决定留在 decisions 里（挂载摘要、Profile 来源、就绪判据、被拒次数）；
 *   2. 落盘位置：按日分目录、按记录分文件，与 CEP 的账本同构，回传时可直接扫目录。
 *
 * 布局：<claude-home>/manifests/YYYY-MM-DD/<manifest_id>.jsonl。一行一条记录，只追加
 * 不改写——否则「账本记录的是落盘那一刻的事实」这条前提就不成立。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { join } from 'node:path'

import { isoWithOffset, resolveClaudeHome } from './paths.js'
import {
  OUTCOMES,
  buildLedgerRecord,
  contentDigest as sdkContentDigest,
  writeLedgerLine
} from './sdk.js'

export { OUTCOMES }

/**
 * 账本摘要：先剔除 hash 与 ts 再算规范化 JSON 的 SHA-256。
 *
 * 为什么剔除：ts 是落盘时刻、hash 是摘要自身；算进去会让同一份内容在不同时刻得到
 * 不同 hash，比对失去意义。SDK 的 contentDigest 是「对给定值原样取摘要」的通用函数，
 * 剔除这一步是本仓库的既有口径，因此在门面这里包一层。
 */
export function contentDigest(record) {
  const clone = {}
  for (const key of Object.keys(record)) {
    if (key === 'hash' || key === 'ts') continue
    clone[key] = record[key]
  }
  return sdkContentDigest(clone)
}

/**
 * 构造一条账本记录（字段与线上 Manifest 逐字段一致）。
 *
 * 参数:
 *   input.profile / scene / principal / resolvedBy: 口径与主体。
 *   input.tools: 本轮实际接入的工具清单（含 name、constraints、authz）。
 *   input.mount: 挂载摘要，写进 decisions.mount。
 *   input.turns: 轮次统计，写进 decisions.turns（字段归一化由 SDK 做）。
 *   input.outcome / error: 结果与拦截原因（非 success 时必填）。
 *   input.decisions / latency / usage / manifestId / bundleId / nowMs: 透传。
 * 返回: 可直接落盘与回传的记录对象。
 */
export function buildManifestRecord(input) {
  const source = input === null || input === undefined ? {} : input
  const decisions = source.decisions !== null && typeof source.decisions === 'object'
    ? { ...source.decisions }
    : {}
  if (source.mount !== null && source.mount !== undefined) {
    decisions.mount = {
      servers: Array.isArray(source.mount.servers) ? source.mount.servers : [],
      merged_providers: Array.isArray(source.mount.mergedProviders) ? source.mount.mergedProviders : [],
      channels: Array.isArray(source.mount.channels) ? source.mount.channels : []
    }
  }
  return buildLedgerRecord({
    profile: source.profile,
    scene: source.scene,
    principal: source.principal,
    resolvedBy: source.resolvedBy,
    tools: source.tools,
    turns: source.turns,
    runtimeLabel: source.runtimeLabel,
    decisions,
    conflicts: source.conflicts,
    dropped: source.dropped,
    outcome: OUTCOMES.includes(source.outcome) ? source.outcome : 'success',
    error: source.error === undefined ? null : source.error,
    latency: source.latency,
    usage: source.usage,
    manifestId: source.manifestId,
    bundleId: source.bundleId,
    // 时间必须由调用方注入：核心不读机器时钟，宿主在这里给出默认值。
    nowMs: Number.isFinite(source.nowMs) ? source.nowMs : Date.now()
  })
}

/**
 * 创建本地账本。
 *
 * 参数: options.home（隔离 home）、options.root（缺省 <home>/manifests）、options.now。
 * 返回: { append, pathOf, root, home }。
 */
export function createManifestLedger(options) {
  const settings = options === null || options === undefined ? {} : options
  const home = resolveClaudeHome(settings.home)
  const root = typeof settings.root === 'string' && settings.root.trim() !== ''
    ? settings.root.trim()
    : join(home, 'manifests')
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()

  /** 单条记录的落盘路径（目录取记录自身 ts 的日期，不取写盘当天）。 */
  function pathOf(record) {
    const source = record !== null && typeof record === 'object' ? record : {}
    const ts = typeof source.ts === 'string' ? source.ts : isoWithOffset(now())
    return join(root, ts.length >= 10 ? ts.slice(0, 10) : isoWithOffset(now()).slice(0, 10), String(source.manifest_id) + '.jsonl')
  }

  /**
   * 追加一条记录：一行一条 JSON 且末尾带换行——CEP 的读取器按行解析，少一个换行会让
   * 最后一条与下一条粘在一起。
   * @returns {{path: string}} 落盘路径。
   */
  function append(record) {
    if (record === null || typeof record !== 'object') {
      throw new TypeError('账本 append 需要一条记录对象')
    }
    if (typeof record.manifest_id !== 'string' || record.manifest_id === '') {
      throw new TypeError('账本记录缺少 manifest_id：它同时是文件名与幂等键。')
    }
    return { path: writeLedgerLine(record, { root }) }
  }

  return { append, pathOf, root, home }
}
