/**
 * 场景解析的宿主侧薄封装（scene-resolver）。
 *
 * 【本文件只剩两件事】
 * 判定语义（规则归一化、纯匹配、择优顺序、四种结局、错误文案）全部收在 SDK 的 scene
 * 模块里，三个宿主共用同一份确定性实现，也因此能进契约用例与跨语言差分。这里只保留：
 *   ① 会话记忆：一个 Map，按 agent 记「上一次成功解析的场景」；
 *   ② 日志：把被跳过的坏规则、零命中回落、配置兜底翻译成运维能看的告警。
 *
 * 【为什么记忆不能进 SDK】
 * resolveScene 是纯函数：只算不记。带状态的解析器没法进契约用例，也没法跨语言比对——
 * 同一份输入换个调用顺序就得到不同结论。因此「算」与「记」必须分开：SDK 只算，谁持有
 * 会话谁记账。本文件就是 DSH 侧的记账层。
 *
 * 【为什么这里一个 Profile 字段名都没有】
 * 规则从哪来这件事收在 SDK 的 intentRulesOf 里。适配器对 Profile 的认知越少，
 * 以后改字段名要改的地方越少；这也是前几轮「适配器里不许出现 Profile 字段名」的落点。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { matchIntent, normalizeIntentRules, resolveScene } from './sdk.js'

/** 缺省日志门面：不传 logger 时保持静默，不擅自写标准输出。 */
const SILENT_LOGGER = Object.freeze({ info: () => {}, warn: () => {} })

/**
 * 创建场景解析器（带会话记忆的宿主侧封装）。
 *
 * 参数:
 *   options.rules: Profile 下发的规则原文（原样传入，归一化在 SDK 里做）。
 *   options.defaultScene: 挂载期由配置决定的场景名；零命中且无记忆时的兜底。
 *   options.logger: 日志门面（info/warn），可省略。
 *
 * 返回: { match, resolve, remember, lastOf, forget }。
 * match 是纯匹配（零命中返回 null）；resolve 带记忆与默认场景，零命中且无记忆无默认时
 * 抛 SDK 的 SceneUnresolvedError。
 * @param {object} [options] 见上。
 * @returns {object} 解析器。
 */
export function createSceneResolver(options) {
  const settings = options === null || options === undefined ? {} : options
  const logger = settings.logger === undefined || settings.logger === null ? SILENT_LOGGER : settings.logger
  const rules = Array.isArray(settings.rules) ? settings.rules : []
  // 归一化只用来数「被跳过的坏规则」：规则是配置资产，坏一条不该让整个场景不可用，
  // 但也不能静默。真正参与判定的是原样的 rules，归一化由 SDK 在每次调用里做。
  const normalized = normalizeIntentRules(rules)
  if (normalized.skipped > 0) {
    logger.warn(
      'Profile 的意图规则里有 ' + String(normalized.skipped) +
        ' 条形态不合法（缺 profile、或缺 keywords 与 entities），已跳过。'
    )
  }
  /** 每个会话（以 agent 对象为键）上一次成功解析出的场景。 */
  const memory = new Map()

  /**
   * 解析场景（带记忆与默认场景）。
   *
   * 每次调用把上一次场景取出来传进 SDK、把结果里的 scene 存回去——「记」只有这一步。
   * @param {string} task 本轮任务原文。
   * @param {unknown} key 会话键（通常是 agent 对象）；可为 undefined。
   * @returns {object} SDK 的解析结果（含 scene、matched、reason、resolvedBy 等）。
   * @throws {Error} 零命中、无记忆、无默认场景时抛 SceneUnresolvedError。
   */
  function resolve(task, key) {
    const lastScene = key === undefined || key === null ? undefined : memory.get(key)
    const result = resolveScene({ task, rules, lastScene, defaultScene: settings.defaultScene })
    // 无条件写回：沿用分支也要记，否则第二轮的 reason 会从 configured 变回 configured，
    // 多轮对话里 reason 的序列就与服务端口径对不上。
    if (key !== undefined && key !== null) memory.set(key, result.scene)
    if (result.reason === 'memory') {
      logger.info('任务未命中任何意图规则，沿用上一次成功解析的场景：' + result.scene)
    } else if (result.reason === 'configured') {
      logger.info('任务未命中任何意图规则且无记忆，采用配置场景：' + result.scene)
    }
    return result
  }

  return {
    match: (task) => matchIntent(task, rules),
    resolve,
    remember(key, scene) {
      if (key === undefined || key === null) return
      if (typeof scene !== 'string' || scene.trim() === '') return
      memory.set(key, scene.trim())
    },
    lastOf(key) {
      return key === undefined || key === null ? undefined : memory.get(key)
    },
    forget(key) {
      if (key === undefined || key === null) return
      memory.delete(key)
    }
  }
}
