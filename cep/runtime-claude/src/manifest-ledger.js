/**
 * 本地账本（manifest-ledger）：把每一轮的事实写成 CEP 能直接认的 JSONL。
 *
 * 【为什么运行时自己写账本】
 * 运行时自持执行之后，CEP 不再参与每一轮：它不知道这一轮用了哪份口径、下发了哪些
 * 工具、耗时多少、有没有被拦。可追溯性不能因此丢掉，因此运行时在本地按 Manifest
 * 的字段口径落一份 JSONL，事后批量回传（POST /v1/manifests/batch，按 manifest_id
 * 幂等）。字段在这里必须与线上 Manifest 逐字段一致：两套字段名意味着服务端要为
 * 本地账本再写一套解析，而那份解析迟早与线上漂移。
 *
 * 【落盘布局与服务端同构】
 *   <claude-home>/manifests/YYYY-MM-DD/<manifest_id>.jsonl
 * 按日分目录、按记录分文件，与 CEP 的账本一致，回传时可以直接按目录扫。
 * 一行一条记录，只追加不改写：任何后到的信息（如用量回写）都作为新事件追加，
 * 绝不回改已有行——否则「账本记录的是落盘那一刻的事实」这条前提就不成立。
 *
 * 【hash 覆盖哪些字段】
 * 排除 hash 自身与 ts：这两个字段分别是「对内容的摘要」与「落盘时刻」，把它们算
 * 进摘要会让同一份内容在不同时刻得到不同 hash，比对就失去意义。计算前先做规范化
 * JSON（键按字典序），保证跨进程、跨机器一致。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isoWithOffset, resolveClaudeHome } from './paths.js'

/** 账本记录的结果取值，与线上 Manifest 的 outcome 词表一致。 */
export const OUTCOMES = Object.freeze(['success', 'degraded', 'blocked'])

/** 场景解析来源取值，与线上 Manifest 的 resolved_by 词表一致。 */
export const RESOLVED_BY = Object.freeze(['user_explicit', 'intent_rules', 'agent_default'])

/** Crockford base32 字母表，用于生成 ULID 风格的时间有序标识。 */
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * 生成一个 ULID 风格的时间有序标识（26 字符）。
 *
 * 为什么不用随机 UUID：账本按日分目录，同一目录下按文件名排序时，时间有序的名字
 * 等价于按写入顺序排序，排查时不需要再打开文件读 ts。
 * @param {number} epochMs 毫秒时间戳。
 * @param {function} random 0 到 1 的随机源，测试可注入固定值。
 * @returns {string}
 */
function newUlid(epochMs, random) {
  let timePart = ''
  let remaining = Math.max(0, Math.floor(epochMs))
  for (let index = 0; index < 10; index += 1) {
    timePart = BASE32[remaining % 32] + timePart
    remaining = Math.floor(remaining / 32)
  }
  let randomPart = ''
  for (let index = 0; index < 16; index += 1) {
    const value = Math.floor(random() * 32)
    randomPart += BASE32[value >= 32 ? 31 : value]
  }
  return timePart + randomPart
}

/**
 * 生成确定性 JSON：对象键按字典序排列。
 * @param {unknown} value 任意可 JSON 化的值。
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  const parts = []
  for (const key of keys) {
    parts.push(JSON.stringify(key) + ':' + canonicalJson(value[key]))
  }
  return '{' + parts.join(',') + '}'
}

/** 取规范化 JSON 内容的 sha256 摘要（带算法前缀，与线上 hash 形态一致）。 */
export function contentDigest(record) {
  const clone = {}
  for (const key of Object.keys(record)) {
    if (key === 'hash' || key === 'ts') continue
    clone[key] = record[key]
  }
  return 'sha256:' + createHash('sha256').update(canonicalJson(clone), 'utf8').digest('hex')
}

/** 取某毫秒时刻对应的 +08:00 日期串，用作账本子目录名。 */
function dayOf(epochMs) {
  return isoWithOffset(epochMs).slice(0, 10)
}

/** 把毫秒数保留三位小数；非数字按 0 处理。 */
function round3(value) {
  const number = Number.isFinite(value) ? value : 0
  return Math.round(number * 1000) / 1000
}

/**
 * 构造一条账本记录。
 *
 * 参数:
 *   input.profile: 校验过的 Profile（spec_version 与 budget 取自它）。
 *   input.scene: 场景名。
 *   input.principal: 主体引用。
 *   input.resolvedBy: user_explicit、agent_default 或 intent_rules。
 *   input.tools: 本轮实际接入的工具清单（含 name、constraints、authz）。
 *   input.mount: 接入计划摘要（通道、server 名、被合并的 provider），写进 decisions。
 *   input.turns: 轮次统计（消息数、工具调用次数）。
 *   input.outcome: success、degraded 或 blocked。
 *   input.error: 拦截原因（非 success 时必填）。
 *   input.decisions: 额外决策留痕。
 *   input.latency: { resolve, route, build } 毫秒。
 *   input.usage: 运行时的用量或结果摘要（可缺省）。
 *   input.manifestId / input.bundleId: 可选，测试注入固定标识。
 *   input.nowMs: 可选时间源。
 *
 * 返回:
 *   可直接落盘与回传的记录对象。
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

  const budget = profile.budget !== null && typeof profile.budget === 'object' ? profile.budget : {}
  const maxInput = Number.isFinite(budget.max_input) ? budget.max_input : null
  const outputReserve = Number.isFinite(budget.output_reserve) ? budget.output_reserve : null
  if (maxInput === null || outputReserve === null) {
    throw new TypeError(
      'Profile 缺少 budget.max_input 或 budget.output_reserve：账本记录的预算字段是必填项，' +
        '宁可不写也不要写一条自相矛盾的记录。'
    )
  }

  const nowMs = Number.isFinite(source.nowMs) ? source.nowMs : Date.now()
  const random = typeof source.random === 'function' ? source.random : Math.random
  const latency = source.latency !== null && typeof source.latency === 'object' ? source.latency : {}
  const resolveMs = round3(latency.resolve)
  const routeMs = round3(latency.route)
  const buildMs = round3(latency.build)
  // total 取三项之和的三位小数：账本校验要求 total 不小于分项之和，直接取和
  // 可以避免四次独立取整带来的自相矛盾。
  const totalMs = round3(resolveMs + routeMs + buildMs)

  const preloaded = []
  for (const section of Array.isArray(profile.stable_sections) ? profile.stable_sections : []) {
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
  for (const tool of Array.isArray(source.tools) ? source.tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    toolsSupplied.push({
      name,
      constraints: tool.constraints !== null && typeof tool.constraints === 'object' ? tool.constraints : {},
      authz: tool.authz !== null && typeof tool.authz === 'object' ? tool.authz : {}
    })
  }

  const decisions = source.decisions !== null && typeof source.decisions === 'object' ? { ...source.decisions } : {}
  const mount = source.mount
  if (mount !== null && mount !== undefined) {
    decisions.mount = {
      servers: Array.isArray(mount.servers) ? mount.servers : [],
      merged_providers: Array.isArray(mount.mergedProviders) ? mount.mergedProviders : [],
      channels: Array.isArray(mount.channels) ? mount.channels : []
    }
  }
  const turns = source.turns
  if (turns !== null && turns !== undefined) {
    decisions.turns = {
      messages: Number.isFinite(turns.messages) ? turns.messages : 0,
      tool_calls: Number.isFinite(turns.toolCalls) ? turns.toolCalls : 0,
      tool_results: Number.isFinite(turns.toolResults) ? turns.toolResults : 0
    }
  }
  if (typeof source.runtimeLabel === 'string' && source.runtimeLabel !== '') {
    decisions.runtime = source.runtimeLabel
  }

  const record = {
    manifest_id:
      typeof source.manifestId === 'string' && source.manifestId !== ''
        ? source.manifestId
        : 'manifest_' + newUlid(nowMs, random),
    bundle_id:
      typeof source.bundleId === 'string' && source.bundleId !== ''
        ? source.bundleId
        : 'bundle_' + newUlid(nowMs, random),
    spec_version: typeof profile.spec_version === 'string' ? profile.spec_version : 'unknown',
    profile: typeof source.scene === 'string' && source.scene !== ''
      ? source.scene
      : String(profile.profile_name),
    principal_ref: typeof source.principal === 'string' && source.principal !== ''
      ? source.principal
      : 'unknown',
    resolved_by: RESOLVED_BY.includes(source.resolvedBy) ? source.resolvedBy : 'agent_default',
    preloaded,
    tools_supplied: toolsSupplied,
    decisions,
    conflicts: Array.isArray(source.conflicts) ? source.conflicts.slice() : [],
    dropped: Array.isArray(source.dropped) ? source.dropped.slice() : [],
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
    ts: isoWithOffset(nowMs)
  }
  record.hash = contentDigest(record)
  return record
}

/**
 * 创建本地账本。
 *
 * 参数:
 *   options.home: 隔离 home；缺省按 paths.resolveClaudeHome 推导。
 *   options.root: 账本根目录；缺省 $HOME/manifests。
 *   options.now: 注入时钟。
 *
 * 返回:
 *   { append, pathOf, root, readAll }
 */
export function createManifestLedger(options) {
  const settings = options === null || options === undefined ? {} : options
  const home = resolveClaudeHome(settings.home)
  const root =
    typeof settings.root === 'string' && settings.root.trim() !== ''
      ? settings.root.trim()
      : join(home, 'manifests')
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()

  /** 单条记录的落盘路径。 */
  function pathOf(record) {
    const epochMs = Date.parse(record.ts)
    const day = Number.isFinite(epochMs) ? dayOf(epochMs) : dayOf(now())
    return join(root, day, record.manifest_id + '.jsonl')
  }

  /**
   * 追加一条记录。
   *
   * 写法固定为「一行一条 JSON」，末尾带换行：CEP 的账本读取器按行解析，
   * 少一个换行会让最后一条在追加场景下与下一条粘在一起。
   * @param {object} record buildManifestRecord 的产物。
   * @returns {{path: string, bytes: number}}
   */
  function append(record) {
    if (record === null || typeof record !== 'object') {
      throw new TypeError('账本 append 需要一条记录对象')
    }
    if (typeof record.manifest_id !== 'string' || record.manifest_id === '') {
      throw new TypeError('账本记录缺少 manifest_id：它同时是文件名与幂等键。')
    }
    const target = pathOf(record)
    const line = JSON.stringify(record) + '\n'
    mkdirSync(dirname(target), { recursive: true })
    appendFileSync(target, line, 'utf8')
    return { path: target, bytes: Buffer.byteLength(line, 'utf8') }
  }

  return {
    append,
    pathOf,
    root,
    home
  }
}
