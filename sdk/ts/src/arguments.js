/**
 * 工具参数（arguments）：合并场景默认参数、按 inputSchema 过滤成合法入参。
 *
 * 【这两件事为什么必须分开】
 *   合并解决「没人补必填参数」：场景恒定的口径（本体查询的 domain）必须在调用前补上，
 *     否则工具在清单里看着可用、实际一个都调不动。
 *   过滤解决「补多了」：Profile 的 constraints 混了三类键（工具入参、场景级口径清单、
 *     声明性约束），而 MCP 的 inputSchema 是 additionalProperties:false，把后两类
 *     发过去会被服务端判非法。这是第三方开发者实测卡住的第 4 个坑。
 * 一个函数只做一件事，两个方向都不会被对方的特殊情形污染。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { isPlainObject } from './errors.js'

/** 任务占位符：调用期替换成当轮任务全文。 */
const TASK_PLACEHOLDER = '{task}'

/**
 * 合并默认参数并把 {task} 替换成本轮任务文本。
 *
 * 合并优先级（低到高）：channel_config.default_arguments < tool.argument_defaults < callArgs。
 * 为什么本轮参数最高：argument_defaults 是「本场景恒定」的缺省，不是强制；
 * 为什么 argument_defaults 高于 channel 默认：Spec 是业务裁决出来的场景事实，
 * channel_config 是技术配置，冲突时以业务为准。
 *
 * {task} 规则：
 *   - 只处理默认参数的字符串值，替换所有出现处（split/join 语义）；
 *   - 本轮任务文本为空时保留字面量并往 ctx.warnings 追加一条告警，绝不替换成空串
 *     （空串会让检索变成全库扫描，比失败更难发现）；
 *   - 被本轮参数覆盖的默认值不再替换、也不告警，因为它根本不会发出去；
 *   - 非字符串值原样保留，不做类型转换。
 *
 * @param {unknown} tool Profile 里的工具对象。
 * @param {unknown} callArgs 本轮调用方参数。
 * @param {unknown} ctx 调用上下文，读 ctx.task 与可选的可写数组 ctx.warnings。
 * @returns {object} 合并后的参数对象。
 */
export function mergeToolArguments(tool, callArgs, ctx) {
  const source = isPlainObject(tool) ? tool : {}
  const config = isPlainObject(source.channel_config) ? source.channel_config : {}
  const calls = isPlainObject(callArgs) ? callArgs : {}
  const context = isPlainObject(ctx) ? ctx : {}
  const warnings = Array.isArray(context.warnings) ? context.warnings : null
  const task = typeof context.task === 'string' ? context.task : ''
  const toolName = typeof source.name === 'string' ? source.name.trim() : ''

  const defaults = mergeDefaultLayers(config, source)
  const merged = {}
  for (const key of Object.keys(defaults)) {
    let value = defaults[key]
    if (Object.hasOwn(calls, key) === false && typeof value === 'string' && value.includes(TASK_PLACEHOLDER)) {
      if (task === '') {
        if (warnings !== null) {
          warnings.push(
            '工具 ' + toolName + ' 的默认参数 ' + key +
              ' 含 {task} 占位符，但本轮没有任务文本可替换，将原样发出。'
          )
        }
      } else {
        value = value.split(TASK_PLACEHOLDER).join(task)
      }
    }
    merged[key] = value
  }

  for (const key of Object.keys(calls)) {
    merged[key] = calls[key]
  }
  return merged
}

/**
 * 只合并两层默认参数，不做 {task} 替换。
 *
 * 给接入计划用：计划是静态产物，替换需要本轮任务文本，属于调用期；
 * 因此 plan.toolArguments 里刻意保留字面量 {task}。
 * @param {object} config channel_config 对象。
 * @param {object} tool 工具对象。
 * @returns {object} 合并后的默认参数（可能是空对象）。
 */
export function mergeDefaultLayers(config, tool) {
  const merged = {}
  for (const layer of [config.default_arguments, tool.argument_defaults]) {
    if (isPlainObject(layer) === false) continue
    for (const key of Object.keys(layer)) merged[key] = layer[key]
  }
  return merged
}

/**
 * 按工具 inputSchema 过滤 constraints，剔除不合法的键。
 *
 * 三分类（这是契约的核心）：
 *   - 工具入参：measure、definition_version、max_results、domain、query，保留；
 *   - 场景级口径清单：measures，剔除（只留痕，不是参数）；
 *   - 声明性约束：require_source_uri、valid_from，剔除（不许发给服务端）。
 *
 * 规则细节：
 *   - inputSchema 不是对象、或没有 properties 对象时不做裁剪（没有可比对的声明，
 *     裁剪等于猜），dropped 为空；
 *   - 只保留 properties 声明过的键，其余记入 dropped；
 *   - 值为 null 也保留（可能表示显式置空），只有未声明的键才丢弃；
 *   - dropped 按字典序升序输出，让两种语言的遍历顺序差异不影响比对；
 *   - 本函数不补参：query 这类必填参数由 mergeToolArguments 补，补参不是过滤的职责。
 *
 * @param {unknown} inputSchema 工具的 inputSchema。
 * @param {unknown} constraints Profile 固化的约束。
 * @returns {{args: object, dropped: string[]}} 过滤结果。
 */
export function filterArguments(inputSchema, constraints) {
  const source = isPlainObject(constraints) ? constraints : {}
  const schema = isPlainObject(inputSchema) ? inputSchema : null
  const properties = schema !== null && isPlainObject(schema.properties) ? schema.properties : null

  const args = {}
  const dropped = []
  for (const key of Object.keys(source)) {
    if (properties !== null && Object.hasOwn(properties, key) === false) {
      dropped.push(key)
      continue
    }
    args[key] = source[key]
  }

  dropped.sort()
  return { args, dropped }
}

/**
 * 已知的声明性约束键：只留痕，绝不允许发给 MCP 服务端。
 *
 * 这三个键是跨 Profile 的固定词表，不是某个工具的特例：
 *   measures             场景级口径清单（列表，不是工具参数）
 *   require_source_uri   取证要求（给模型的约束，不是入参）
 *   valid_from           口径生效日期（声明性元数据）
 */
export const DECLARATIVE_KEYS = Object.freeze(['require_source_uri', 'valid_from', 'measures'])

/**
 * 在没有 inputSchema 时按已知键名剔除声明性约束。
 *
 * 【为什么必须有这个兜底】
 * 主路径是 filterArguments：有 schema 时按 properties 裁剪更准。但有些宿主拿不到
 * schema——例如 Claude 的 canUseTool 回调里没有 MCP 的 inputSchema（schema 在握手后
 * 由 SDK 自己持有，回调里没有）。那种情况下如果完全不过滤，measures、valid_from
 * 会被当成入参发给服务端，而 inputSchema 是 additionalProperties:false，每次调用
 * 都会因「参数不合法」失败。
 *
 * 与 filterArguments 的分工：有 schema 用 filterArguments（更准，能发现未知键）；
 * 没有 schema 用本函数（只挡已知的声明性键，其余一律保留——不能猜哪个是参数）。
 * @param {unknown} constraints Profile 固化的约束。
 * @returns {{args: object, dropped: string[]}} 过滤结果。
 */
export function stripDeclarativeKeys(constraints) {
  const source = isPlainObject(constraints) ? constraints : {}
  const args = {}
  const dropped = []
  for (const key of Object.keys(source)) {
    if (DECLARATIVE_KEYS.includes(key)) {
      dropped.push(key)
      continue
    }
    args[key] = source[key]
  }
  dropped.sort()
  return { args, dropped }
}

/**
 * 判断对象里是否有至少一个键（供「默认参数非空才登记」这类判断复用）。
 * @param {object} value 待判断对象。
 * @returns {boolean} 至少一个键时返回 true。
 */
export function hasAnyKey(value) {
  return isPlainObject(value) && Object.keys(value).length > 0
}
