/**
 * 本地场景解析（scene）：把「用意图规则判定场景」这件事从宿主适配器下沉进 SDK。
 *
 * 【为什么场景解析要放在 SDK 里】
 * 改造前每轮把任务文本发给 CEP 的 /v1/context/resolve，由服务端跑优先级链。这条链路
 * 有两个实测缺陷：
 * ① 多轮对话第三轮 SCENE_UNRESOLVED：「那改善建议呢，按 SOP 该怎么做」不含任何关键
 * 词，服务端 Fail Closed。可在人看来它仍属同一场景，只是没提业务名词。
 * ② 口径只能靠每轮任务文本命中指标名来倒推，第二轮 definition_version 静默丢失。
 * 因此规则随 Profile 下发到本地，判据固定为「命中即采用、零命中沿用上一次」。
 *
 * 【为什么状态必须外置】
 * 最早的实现是 createSceneResolver，内部持有一个按会话记「上一次场景」的 Map。带状态
 * 的东西没法进契约用例，也没法跨语言比对：同一个输入在不同的调用序下得到不同结论。
 * 现在拆成两层：
 *   - 本文件只提供纯函数，上一次场景由 lastScene 入参传入，函数只算不记；
 *   - 适配器自己保留那份会话记忆（一个 Map，几行代码），每次把 lastScene 取出来传进来、
 *     把结果里的 scene 存回去。
 * 这样同一份输入在 TS、Python 与任何第三个实现里都必然得到同一个结论。
 *
 * 【为什么匹配口径是子串包含而不是分词】
 * 关键词与实体都是中文词，中文之间没有词边界；用正则或分词只会引入不可复现的差异。
 * 子串包含在审计时能对着原文逐字核对，这是这套规则唯一需要的性质。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { CepSdkError, isPlainObject } from './errors.js'

/** 任务文本在错误信息里的最大长度（按 Unicode 码点计），避免把整段长文贴进日志。 */
const TASK_EXCERPT_CHARS = 40

/**
 * 本地未能解析出场景（零命中、无记忆、无默认场景）。
 *
 * code 与服务端的 SCENE_UNRESOLVED 对齐：调用方按错误码分支时不必区分「服务端拒绝」与
 * 「本地拒绝」，两者的处置都是回问用户。
 */
export class SceneUnresolvedError extends CepSdkError {
  /**
   * 参数:
   *   task: 本轮任务原文（原样保留，便于调用方落账）。
   *   availableScenes: 可选场景清单（去重、保持声明顺序）。
   */
  constructor(task, availableScenes) {
    const scenes = Array.isArray(availableScenes) ? availableScenes.slice() : []
    const hint =
      scenes.length === 0
        ? '当前 Profile 没有声明任何意图规则，因此没有可选场景。'
        : '可选场景：' + scenes.join('、') + '。'
    super(
      '本地场景解析失败：任务「' + excerptTask(task) + '」没有命中任何意图规则的关键词或实体，' +
        '且本会话还没有成功解析过的场景。' +
        hint +
        '请在任务里带上场景关键词，或在配置里用 sceneHint 显式指定场景。',
      // 场景解析失败必须停：用错场景继续作答比直接回问用户贵得多。
      { code: 'SCENE_UNRESOLVED', allowContinue: false }
    )
    this.name = 'SceneUnresolvedError'
    this.availableScenes = scenes
    this.task = task
  }
}

/**
 * 截断任务文本用于提示：错误信息不得原样贴上整段长文。
 *
 * 长度按 Unicode 码点计（Array.from 把代理对折成一个元素），与 Python 侧的切片语义
 * 一致。若按 UTF-16 码元切，含 emoji 的任务在两种语言里会截出不同的前缀，
 * 「两侧错误文案逐字节相同」这条契约就断了。
 * @param {unknown} task 任务原文。
 * @returns {string} 短样式。
 */
function excerptTask(task) {
  const text = typeof task === 'string' ? task.trim() : ''
  if (text === '') return '（空任务）'
  const chars = Array.from(text)
  if (chars.length <= TASK_EXCERPT_CHARS) return text
  return chars.slice(0, TASK_EXCERPT_CHARS).join('') + '…'
}

/**
 * 归一化一个词表：只留字符串，裁掉两侧空白，丢掉空串。
 * @param {unknown} value 规则里的 keywords 或 entities 原文。
 * @returns {string[]} 可参与匹配的词。
 */
function normalizeWordList(value) {
  if (!Array.isArray(value)) return []
  const words = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const word = item.trim()
    if (word !== '') words.push(word)
  }
  return words
}

/**
 * 判断一个值是不是有限数（布尔不是数字：Number.isFinite(true) 为假）。
 * @param {unknown} value 待判定的值。
 * @returns {boolean} 是有限数时返回 true。
 */
function isFiniteScore(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 归一化意图规则：丢掉形态不合法、无法参与匹配的条目。
 *
 * 不抛错是刻意的：规则是配置资产，坏一条不该让整个场景不可用；但也不能静默——调用方
 * 会拿到 skipped 计数，知道某条规则被跳过。
 * @param {unknown} rules Profile 下发的规则数组。
 * @returns {{rules: object[], skipped: number}} 可用规则与被跳过的条数。
 */
export function normalizeIntentRules(rules) {
  if (!Array.isArray(rules)) return { rules: [], skipped: 0 }
  const accepted = []
  let skipped = 0
  for (const rule of rules) {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
      skipped += 1
      continue
    }
    const profile = typeof rule.profile === 'string' ? rule.profile.trim() : ''
    if (profile === '') {
      skipped += 1
      continue
    }
    const keywords = normalizeWordList(rule.keywords)
    const entities = normalizeWordList(rule.entities)
    if (keywords.length === 0 && entities.length === 0) {
      skipped += 1
      continue
    }
    accepted.push({
      // rule_id 缺失或为空串时回落成 profile 名：场景名本身就是最稳的兜底标识。
      ruleId: typeof rule.rule_id === 'string' && rule.rule_id !== '' ? rule.rule_id : profile,
      profile,
      keywords,
      entities,
      score: isFiniteScore(rule.score) ? rule.score : 0
    })
  }
  return { rules: accepted, skipped }
}

/**
 * 比较两个候选，返回正数表示 a 更优。
 *
 * 排序键依次为：命中总数、关键词命中数、规则声明的 score、声明顺序。用声明顺序兜底是
 * 为了确定性：两条规则得分完全相同时，每次都必须给出同一个结论，否则同一个会话里同一
 * 句话可能落到不同场景。
 * @param {object} a 候选。
 * @param {object} b 候选。
 * @returns {number} 比较结果。
 */
function compareCandidate(a, b) {
  if (a.hits !== b.hits) return a.hits - b.hits
  if (a.keywords.length !== b.keywords.length) return a.keywords.length - b.keywords.length
  if (a.score !== b.score) return a.score - b.score
  // 完全同分时取声明更早的那条：顺序是配置里写死的，因此仍然确定。
  // b.order - a.order 为正表示 a 的 order 更小（声明更早），即 a 更优。
  return b.order - a.order
}

/**
 * 在已归一化的规则上做一次纯匹配（不再归一化，供 resolveScene 复用）。
 * @param {unknown} task 任务原文。
 * @param {object[]} rules 已归一化的规则。
 * @returns {object|null} 命中结果；零命中时为 null。
 */
function matchNormalized(task, rules) {
  const text = typeof task === 'string' ? task : ''
  if (text.trim() === '' || rules.length === 0) return null
  let best = null
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    const hitKeywords = rule.keywords.filter((word) => text.includes(word))
    const hitEntities = rule.entities.filter((word) => text.includes(word))
    const total = hitKeywords.length + hitEntities.length
    if (total === 0) continue
    const candidate = {
      scene: rule.profile,
      ruleId: rule.ruleId,
      score: rule.score,
      keywords: hitKeywords,
      entities: hitEntities,
      hits: total,
      // order 取归一化后的下标：被跳过的坏规则不占位，两侧实现才对得上。
      order: index
    }
    if (best === null || compareCandidate(candidate, best) > 0) best = candidate
  }
  return best
}

/**
 * 对一段任务文本做一次纯匹配（无状态、无副作用）。
 *
 * 入参直接收 Profile 下发的规则原文（含 rule_id 与 profile），内部先归一化再匹配：
 * 调用方不需要先调一次 normalizeIntentRules，少了「忘了归一化」这类错。
 * @param {unknown} task 任务原文。
 * @param {unknown} rules Profile 下发的规则数组。
 * @returns {object|null} 命中结果；零命中时为 null。
 */
export function matchIntent(task, rules) {
  return matchNormalized(task, normalizeIntentRules(rules).rules)
}

/**
 * 取可选场景清单（去重，保持声明顺序），用于错误提示。
 * @param {object[]} rules 已归一化的规则。
 * @param {string|null} defaultScene 配置里的兜底场景。
 * @returns {string[]} 场景名列表。
 */
function availableScenesOf(rules, defaultScene) {
  const scenes = []
  for (const rule of rules) {
    if (!scenes.includes(rule.profile)) scenes.push(rule.profile)
  }
  if (defaultScene !== null && !scenes.includes(defaultScene)) scenes.push(defaultScene)
  return scenes
}

/**
 * 归一化一个「可省略的字符串」：非字符串或全空白一律当作没有。
 * @param {unknown} value 入参。
 * @returns {string|null} 裁掉空白后的值，或 null。
 */
function optionalSceneName(value) {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name === '' ? null : name
}

/**
 * 解析场景（纯函数，状态由调用方持有）。
 *
 * 四种结局（顺序即优先级）：
 *   1. 命中意图规则：reason 与 resolvedBy 都是 intent_rules；
 *   2. 未命中但有 lastScene（本会话上一次成功解析的场景）：reason 为 memory；
 *   3. 未命中、无记忆但有 defaultScene（挂载期由配置决定）：reason 为 configured；
 *   4. 三者都没有：抛 SceneUnresolvedError。
 *
 * resolvedBy 与账本的 resolved_by 词表对齐：命中规则是 intent_rules，其余两种在语义上
 * 属 L2「Agent 默认场景」，不是用户显式选择。
 *
 * 【适配器的记法】把结果里的 scene 原样存回会话记忆即可，不要只在 reason 为
 * configured 时存：现有实现连 configured 分支也会记下来，因此第二轮的 reason 会从
 * configured 变成 memory。少记这一次，多轮对话里 reason 的序列就与服务端口径对不上。
 *
 * @param {object} input 入参。
 * @param {unknown} input.task 本轮任务原文。
 * @param {unknown} input.rules Profile 下发的规则原文。
 * @param {unknown} [input.lastScene] 本会话上一次成功解析的场景；没有则不传。
 * @param {unknown} [input.defaultScene] 配置里的兜底场景；没有则不传。
 * @returns {{scene: string, matched: boolean, ruleId: string|null, keywords: string[],
 *   entities: string[], reason: string, resolvedBy: string}} 解析结果。
 * @throws {SceneUnresolvedError} 零命中、无记忆、无默认场景时抛出。
 */
export function resolveScene(input) {
  const settings = isPlainObject(input) ? input : {}
  const normalized = normalizeIntentRules(settings.rules)
  const lastScene = optionalSceneName(settings.lastScene)
  const defaultScene = optionalSceneName(settings.defaultScene)
  const hit = matchNormalized(settings.task, normalized.rules)
  if (hit !== null) {
    return {
      scene: hit.scene,
      matched: true,
      ruleId: hit.ruleId,
      keywords: hit.keywords.slice(),
      entities: hit.entities.slice(),
      reason: 'intent_rules',
      // resolved_by 取值与服务端 ResolvedBy 对齐：命中意图规则就是 intent_rules。
      resolvedBy: 'intent_rules'
    }
  }
  if (lastScene !== null) {
    return {
      scene: lastScene,
      matched: false,
      ruleId: null,
      keywords: [],
      entities: [],
      reason: 'memory',
      // 零命中时回落到上一次，语义上等同 L2「Agent 默认场景」，不是用户显式选择。
      resolvedBy: 'agent_default'
    }
  }
  if (defaultScene !== null) {
    return {
      scene: defaultScene,
      matched: false,
      ruleId: null,
      keywords: [],
      entities: [],
      reason: 'configured',
      resolvedBy: 'agent_default'
    }
  }
  throw new SceneUnresolvedError(settings.task, availableScenesOf(normalized.rules, defaultScene))
}

/**
 * 从 Profile 里取意图规则原文。
 *
 * 【为什么这个读取点必须集中在这里】
 * 场景解析需要一份「规则从哪来」的知识。把这份知识摊在各宿主适配器里，意味着以后每次
 * 改字段名都要在三个宿主里各找一遍；集中在这一处，适配器对 Profile 的字段认知就只剩
 * 「渲染用的 turn_template」与这个入口。这是 DSH 侧「适配器里不许出现 Profile 字段名」
 * 这条硬判据的落点。
 * @param {unknown} profile CEP 下发的 Profile。
 * @returns {unknown[]} 规则数组；形态不对时为空数组（零规则是合法状态）。
 */
export function intentRulesOf(profile) {
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return []
  const rules = profile.intent_rules
  // 返回拷贝：调用方排序或改写不应污染 Profile 对象。
  return Array.isArray(rules) ? rules.slice() : []
}
