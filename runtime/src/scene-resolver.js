/**
 * 本地场景解析（scene-resolver）：用 Profile 下发的意图规则在运行时侧判定场景。
 *
 * 【为什么场景解析要搬回本地】
 * 改造前每轮把任务文本发给 CEP 的 /v1/context/resolve，由服务端跑优先级链。
 * 这条链路有两个实测缺陷：
 *
 *   1. 多轮对话第三轮失败：第 1 轮「最近华南区域转运时效为什么下降？」命中
 *      timeliness-analysis；第 2 轮「继续看看虎门转运中心的具体情况」也命中；
 *      第 3 轮「那改善建议呢，按 SOP 该怎么做」不含任何场景关键词，服务端
 *      零命中后按 Fail Closed 直接 SCENE_UNRESOLVED。
 *   2. 口径静默丢失：Spec 的 context 只有 budget 与 sources，没有声明场景级
 *      口径的地方，口径只能靠每轮任务文本命中指标名来倒推；文本一换，口径
 *      就丢（实测第二轮 query_metric 只剩 require_source_uri，definition_version
 *      不见了）。
 *
 * 场景与口径本来就是配置，不该每轮重新猜。因此改造后由 Profile 携带
 * intent_rules（keywords / entities / score / profile），运行时用确定性的
 * 关键词与实体匹配来判定场景，零网络、零模型。
 *
 * 【为什么是「保守沿用」而不是「强信号切换」】
 * 这三句在同一个人看来始终是同一个场景，差别只在第 3 句没提到业务名词。
 * 因此规则是：
 *   - 命中任何规则 → 采用该规则声明的场景（这才是真的换话题）；
 *   - 零命中 → 沿用本会话上一次成功解析出的场景（内存记忆）；
 *   - 零命中且没有记忆 → 用挂载期由 sceneHint 决定的默认场景；
 *   - 连默认场景都没有 → 抛错，并在错误里列出可选场景。
 * 刻意不做「新场景强信号才切换」的二次判断：那套判断与服务端解析链各说一套，
 * 只会制造第二种口径。命中即切换、不命中即沿用，是唯一不会自相矛盾的策略。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

/**
 * 本地未能解析出场景（零命中、无记忆、无默认场景）。
 *
 * code 与服务端的 SCENE_UNRESOLVED 对齐：调用方按错误码分支时不必区分
 * 「服务端拒绝」与「本地拒绝」，两者的处置都是回问用户。
 */
export class SceneUnresolvedError extends Error {
  /**
   * 参数:
   *   task: 本次任务原文（截断后的短样式），便于日志定位。
   *   availableScenes: 可选场景名列表，写进错误信息提示用户。
   */
  constructor(task, availableScenes) {
    const scenes = Array.isArray(availableScenes) ? availableScenes : []
    const hint =
      scenes.length === 0
        ? '当前 Profile 没有声明任何意图规则，因此没有可选场景。'
        : '可选场景：' + scenes.join('、') + '。'
    super(
      '本地场景解析失败：任务「' + excerpt(task) + '」没有命中任何意图规则的关键词或实体，' +
        '且本会话还没有成功解析过的场景。' +
        hint +
        '请在任务里带上场景关键词，或在配置里用 sceneHint 显式指定场景。'
    )
    this.name = 'SceneUnresolvedError'
    this.code = 'SCENE_UNRESOLVED'
    this.availableScenes = scenes.slice()
    this.task = task
  }
}

/** 任务文本在错误信息里的最大长度，避免把整段长文贴进日志。 */
const TASK_EXCERPT_CHARS = 40

/**
 * 截断任务文本用于提示。
 * @param {unknown} task 任务原文。
 * @returns {string} 短样式。
 */
function excerpt(task) {
  const text = typeof task === 'string' ? task.trim() : ''
  if (text === '') return '（空任务）'
  if (text.length <= TASK_EXCERPT_CHARS) return text
  return text.slice(0, TASK_EXCERPT_CHARS) + '…'
}

/**
 * 归一化意图规则：丢掉形态不合法、无法参与匹配的条目。
 *
 * 不抛错是刻意的：规则是配置资产，坏一条不该让整个场景不可用；但也不能静默——
 * 调用方会拿到 warn 日志，知道某条规则被跳过。
 * @param {unknown} rules Profile.intent_rules。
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
    const keywords = Array.isArray(rule.keywords)
      ? rule.keywords
          .filter((item) => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item !== '')
      : []
    const entities = Array.isArray(rule.entities)
      ? rule.entities
          .filter((item) => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item !== '')
      : []
    if (keywords.length === 0 && entities.length === 0) {
      skipped += 1
      continue
    }
    accepted.push({
      ruleId: typeof rule.rule_id === 'string' && rule.rule_id !== '' ? rule.rule_id : profile,
      profile,
      keywords,
      entities,
      score: Number.isFinite(rule.score) ? rule.score : 0
    })
  }
  return { rules: accepted, skipped }
}

/**
 * 对一段任务文本做一次纯匹配（无状态、无副作用）。
 *
 * 匹配口径固定为「子串包含」：关键词与实体都是中文词，中文之间没有词边界，
 * 用正则或分词只会引入不可复现的差异。子串包含在审计时也能对着原文逐字核对。
 *
 * 排序键依次为：命中总数、关键词命中数、规则声明的 score、声明顺序。
 * 用「声明顺序」兜底是为了确定性：两条规则得分完全相同时，每次都必须给出
 * 同一个结论，否则同一个会话里同一句话可能落到不同场景。
 * @param {string} task 任务原文。
 * @param {object[]} rules 已归一化的规则。
 * @returns {object|null} 命中结果；零命中时为 null。
 */
export function matchIntent(task, rules) {
  const text = typeof task === 'string' ? task : ''
  if (text.trim() === '' || !Array.isArray(rules) || rules.length === 0) return null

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
      order: index
    }
    if (best === null || compareCandidate(candidate, best) > 0) {
      best = candidate
    }
  }
  return best
}

/**
 * 比较两个候选，返回正数表示 a 更优。
 * @param {object} a 候选。
 * @param {object} b 候选。
 * @returns {number} 比较结果。
 */
function compareCandidate(a, b) {
  if (a.hits !== b.hits) return a.hits - b.hits
  if (a.keywords.length !== b.keywords.length) return a.keywords.length - b.keywords.length
  if (a.score !== b.score) return a.score - b.score
  // 完全同分时取声明更早的那条：顺序是配置里写死的，因此仍然确定。
  return b.order - a.order
}

/**
 * 创建场景解析器。
 *
 * 参数:
 *   options.rules: Profile.intent_rules 原样传入（内部会归一化）。
 *   options.defaultScene: 挂载期由配置决定的场景名；零命中且无记忆时的兜底。
 *   options.logger: 日志门面（info/warn），可省略。
 *
 * 返回:
 *   { match, resolve, remember, lastOf, forget, rules, availableScenes }。
 *   match 是纯匹配（零命中返回 null）；resolve 带记忆与默认场景，
 *   零命中且无记忆无默认时抛 SceneUnresolvedError。
 */
export function createSceneResolver(options) {
  const settings = options === null || options === undefined ? {} : options
  const normalized = normalizeIntentRules(settings.rules)
  const logger = settings.logger === undefined || settings.logger === null
    ? { info: () => {}, warn: () => {} }
    : settings.logger

  if (normalized.skipped > 0) {
    logger.warn(
      'Profile 的意图规则里有 ' + String(normalized.skipped) +
        ' 条形态不合法（缺 profile、或缺 keywords 与 entities），已跳过。'
    )
  }

  const defaultScene =
    typeof settings.defaultScene === 'string' && settings.defaultScene.trim() !== ''
      ? settings.defaultScene.trim()
      : null

  /** 每个会话（以 agent 对象为键）上一次成功解析出的场景。 */
  const memory = new Map()

  /**
   * 可选场景清单（去重，保持声明顺序），用于错误提示。
   * @returns {string[]} 场景名列表。
   */
  function availableScenes() {
    const seen = []
    for (const rule of normalized.rules) {
      if (!seen.includes(rule.profile)) seen.push(rule.profile)
    }
    if (defaultScene !== null && !seen.includes(defaultScene)) seen.push(defaultScene)
    return seen
  }

  /**
   * 解析场景（带记忆与默认场景）。
   *
   * @param {string} task 本轮任务原文。
   * @param {unknown} key 会话键（通常是 agent 对象）；可为 undefined。
   * @returns {{scene: string, matched: boolean, ruleId: string|null, keywords: string[],
   *   entities: string[], reason: string, resolvedBy: string}} 解析结果。
   *   reason 取 intent_rules（规则命中）、memory（沿用上一次）、configured（用配置场景）。
   *
   * 异常:
   *   SceneUnresolvedError: 零命中、无记忆、无默认场景。
   */
  function resolve(task, key) {
    const hit = matchIntent(task, normalized.rules)
    if (hit !== null) {
      if (key !== undefined && key !== null) memory.set(key, hit.scene)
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

    if (key !== undefined && key !== null && memory.has(key)) {
      const remembered = memory.get(key)
      logger.info('任务未命中任何意图规则，沿用上一次成功解析的场景：' + remembered)
      return {
        scene: remembered,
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
      if (key !== undefined && key !== null) memory.set(key, defaultScene)
      logger.info('任务未命中任何意图规则且无记忆，采用配置场景：' + defaultScene)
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

    throw new SceneUnresolvedError(task, availableScenes())
  }

  return {
    match: (task) => matchIntent(task, normalized.rules),
    resolve,
    /**
     * 写入一条场景记忆。
     * @param {unknown} key 会话键。
     * @param {string} scene 场景名。
     * @returns {void}
     */
    remember(key, scene) {
      if (key === undefined || key === null) return
      if (typeof scene !== 'string' || scene.trim() === '') return
      memory.set(key, scene.trim())
    },
    /**
     * 读一条场景记忆。
     * @param {unknown} key 会话键。
     * @returns {string|undefined} 场景名。
     */
    lastOf(key) {
      return key === undefined || key === null ? undefined : memory.get(key)
    },
    /**
     * 清掉一条场景记忆（会话结束时可用）。
     * @param {unknown} key 会话键。
     * @returns {void}
     */
    forget(key) {
      if (key === undefined || key === null) return
      memory.delete(key)
    },
    get rules() {
      return normalized.rules.slice()
    },
    availableScenes
  }
}
