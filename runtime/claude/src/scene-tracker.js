/**
 * 场景解析的会话侧封装（scene-tracker）。
 *
 * 【它解决的两个实测缺陷】
 * 改造前每轮把任务文本发给 CEP 的 /v1/context/resolve，由服务端跑优先级链：
 * ① 多轮对话第三轮 SCENE_UNRESOLVED：「那改善建议呢，按 SOP 该怎么做」不含任何关键
 * 词，服务端 Fail Closed。可在人看来它仍属同一场景，只是没提业务名词。
 * ② 口径只能靠每轮任务文本命中指标名来倒推，第二轮 definition_version 静默丢失。
 * 判据因此固定为「命中即采用、零命中沿用上一次」。
 *
 * 【为什么这里只有记忆，没有判定】
 * 归一化、纯匹配、择优顺序、四种结局与错误文案都在 sdk/cep-sdk-ts 的 scene 模块里：三个宿主
 * 共用同一份实现，才能进契约用例、才能跨语言逐字节比对。本文件只做两件事：
 *   ① 会话记忆：一个变量记「本会话上一次成功解析的场景」（本运行时就是一个会话）；
 *   ② 日志：把被跳过的坏规则、零命中回落、配置兜底翻译成人能看的告警。
 * 带状态的解析器进不了契约用例——同一份输入换个调用顺序就得到不同结论，因此「算」
 * 与「记」必须分开：SDK 只算，谁持有会话谁记账。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { normalizeIntentRules, resolveScene } from './sdk.js'

/** 缺省日志门面：不传 logger 时保持静默，不擅自写标准输出。 */
const SILENT_LOGGER = Object.freeze({ info: () => {}, warn: () => {} })

/**
 * 创建场景跟踪器。
 *
 * 参数:
 *   options.rules: Profile 下发的规则原文（原样传入，归一化在 SDK 里做）。
 *   options.defaultScene: 挂载期由配置决定的场景名；零命中且无记忆时的兜底。
 *   options.logger: 日志门面（info/warn），可省略。
 *
 * 返回: { resolve, lastScene, rules }。resolve 带记忆与默认场景，零命中且无记忆无默认时
 * 抛 SDK 的 SceneUnresolvedError。
 * @param {object} [options] 见上。
 * @returns {object} 跟踪器。
 */
export function createSceneTracker(options) {
  const settings = options === null || options === undefined ? {} : options
  const logger = settings.logger === undefined || settings.logger === null ? SILENT_LOGGER : settings.logger
  const rules = Array.isArray(settings.rules) ? settings.rules : []
  const defaultScene =
    typeof settings.defaultScene === 'string' && settings.defaultScene.trim() !== ''
      ? settings.defaultScene.trim()
      : null
  // 归一化只用来数「被跳过的坏规则」：坏一条不该让整个场景不可用，但也不能静默。
  const normalized = normalizeIntentRules(rules)
  if (normalized.skipped > 0) {
    logger.warn(
      'Profile 的意图规则里有 ' + String(normalized.skipped) +
        ' 条形态不合法（缺 profile、或缺 keywords 与 entities），已跳过。'
    )
  }
  /** 本会话上一次成功解析出的场景。 */
  let lastScene = null

  /**
   * 解析本轮场景，并把结果记成本会话的上一次场景。
   * @param {string} task 本轮任务原文。
   * @returns {object} SDK 的解析结果（含 scene、matched、reason、resolvedBy 等）。
   * @throws {Error} 零命中、无记忆、无默认场景时抛 SceneUnresolvedError。
   */
  function resolve(task) {
    const result = resolveScene({ task, rules, lastScene, defaultScene })
    // 无条件写回：沿用与配置兜底两种分支也要记，否则下一轮的 reason 会退化。
    lastScene = result.scene
    if (result.reason === 'memory') {
      logger.info('任务未命中任何意图规则，沿用上一次成功解析的场景：' + result.scene)
    } else if (result.reason === 'configured') {
      logger.info('任务未命中任何意图规则且无记忆，采用配置场景：' + result.scene)
    }
    return result
  }

  return {
    resolve,
    get lastScene() {
      return lastScene
    },
    get rules() {
      return rules.slice()
    }
  }
}
