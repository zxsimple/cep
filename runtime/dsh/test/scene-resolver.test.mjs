/**
 * 本地场景解析的验收测试（R5）。
 *
 * 【要锁住的缺陷】
 * 改造前每轮把当前这一句发给 CEP 做场景解析：
 *   第 1 轮「最近华南区域转运时效为什么下降？」  命中，OK
 *   第 2 轮「继续看看虎门转运中心的具体情况」    命中，OK
 *   第 3 轮「那改善建议呢，按 SOP 该怎么做」      零命中，服务端 Fail Closed
 * 在人看来第三句仍属同一场景，它只是没提到业务名词。因此本地规则必须是
 * 「命中即采用、零命中即沿用上一次」，而不是每轮重新判一次。
 *
 * 【覆盖】
 *   1. 关键词命中；
 *   2. 实体命中；
 *   3. 零命中回落上一次成功解析的场景（多轮对话第三轮的核心场景）；
 *   4. 命中其他场景的规则时切换；
 *   5. 零命中且无记忆时采用配置场景（挂载期 sceneHint 的兜底）；
 *   6. 零命中且无记忆且无配置场景时抛错，错误信息列出可选场景；
 *   7. 形态不合法的规则被跳过并告警，不影响其余规则；
 *   8. 同分规则按声明顺序确定（确定性，避免同一句话落在不同场景）。
 *
 * 【归一化与纯匹配已下沉到 SDK】
 * 本轮把 normalizeIntentRules 与 matchIntent 收进 sdk/cep-sdk-ts 的 scene 模块，三个宿主共用
 * 同一份实现（契约用例见 sdk/spec/cases/scene-resolution.json，跨语言差分见 sdk-diff）。
 * 本文件因此分两段：前半段测 SDK 的纯函数，后半段测本宿主的薄封装（会话记忆与日志）。
 * 用例一条不删，只把 import 指向 SDK；断言的强度不变。
 *
 * 运行：node --test test/scene-resolver.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SdkSceneUnresolvedError,
  matchIntent,
  normalizeIntentRules
} from '../src/sdk.js'
import { createSceneResolver } from '../src/scene-resolver.js'

/** 时效场景的意图规则（与真实 Profile 同形）。 */
const TIMELINESS_RULE = {
  rule_id: 'rule_timeliness',
  keywords: ['时效', '转运', '延误', '滞留'],
  entities: ['华南区域', '干线'],
  score: 0.95,
  profile: 'timeliness-analysis'
}

/** 客诉场景的意图规则。 */
const COMPLAINT_RULE = {
  rule_id: 'rule_complaint',
  keywords: ['客诉', '投诉', '工单'],
  entities: ['投诉工单'],
  score: 0.9,
  profile: 'complaint-analysis'
}

/**
 * 造一个记录型 logger。
 * @returns {object} logger 与告警容器。
 */
function createLogger() {
  const warns = []
  return { warns, logger: { info: () => {}, warn: (text) => warns.push(String(text)) } }
}

/**
 * 造一个解析器。
 * @param {object} [options] 覆盖参数。
 * @returns {object} 解析器与日志容器。
 */
function resolverFor(options) {
  const captured = createLogger()
  const resolver = createSceneResolver({
    rules: [TIMELINESS_RULE, COMPLAINT_RULE],
    defaultScene: 'timeliness-analysis',
    logger: captured.logger,
    ...(options === undefined ? {} : options)
  })
  return { resolver, ...captured }
}

test('关键词命中：华南转运时效下降命中时效场景', () => {
  const { resolver } = resolverFor()
  const hit = resolver.match('最近华南区域转运时效为什么下降？')

  assert.notEqual(hit, null)
  assert.equal(hit.scene, 'timeliness-analysis')
  assert.equal(hit.ruleId, 'rule_timeliness')
  assert.ok(hit.keywords.includes('时效'))
  assert.ok(hit.keywords.includes('转运'))
})

test('实体命中：只含实体不含关键词也能命中', () => {
  const { resolver } = resolverFor()
  const hit = resolver.match('华南区域的干线现在什么情况')

  assert.notEqual(hit, null)
  assert.equal(hit.scene, 'timeliness-analysis')
  assert.deepEqual(hit.keywords, [], '这一句没有关键词命中')
  assert.ok(hit.entities.includes('干线'), '必须靠实体命中')
})

test('零命中回落上一次成功解析的场景（多轮第三轮不再失败）', () => {
  const { resolver } = resolverFor()
  const key = { session: { id: 'sess-follow-up' } }

  const first = resolver.resolve('最近华南区域转运时效为什么下降？', key)
  assert.equal(first.scene, 'timeliness-analysis')
  assert.equal(first.matched, true)

  const second = resolver.resolve('继续看看华南区域的干线具体情况', key)
  assert.equal(second.scene, 'timeliness-analysis')

  // 第三句不含任何关键词与实体：这正是改造前 SCENE_UNRESOLVED 的那一句。
  const third = resolver.resolve('那改善建议呢，按 SOP 该怎么做', key)
  assert.equal(third.matched, false, '第三句零命中')
  assert.equal(third.scene, 'timeliness-analysis', '必须沿用第一轮解析出的场景')
  assert.equal(third.reason, 'memory', '回落来源必须是内存记忆')
  assert.equal(third.resolvedBy, 'agent_default', '回落在语义上属于 Agent 默认场景层级')
})

test('命中其他场景规则时切换，且记忆跟着更新', () => {
  const { resolver } = resolverFor()
  const key = { session: { id: 'sess-switch' } }

  resolver.resolve('最近华南区域转运时效为什么下降？', key)
  const switched = resolver.resolve('顺便看看虎门中心的客诉集中投诉根因', key)

  assert.equal(switched.matched, true)
  assert.equal(switched.scene, 'complaint-analysis', '命中客诉规则必须切换')
  assert.equal(switched.ruleId, 'rule_complaint')

  // 切换后再次零命中，回落值必须已经是新场景，否则旧场景会一直粘着。
  const followUp = resolver.resolve('那改善建议呢', key)
  assert.equal(followUp.scene, 'complaint-analysis', '记忆必须跟随最近一次成功解析')
})

test('零命中且无记忆时采用配置场景（挂载期 sceneHint 的兜底）', () => {
  const { resolver } = resolverFor()
  const key = { session: { id: 'sess-cold' } }

  const result = resolver.resolve('帮我看点东西', key)
  assert.equal(result.matched, false)
  assert.equal(result.scene, 'timeliness-analysis', '无记忆时用配置场景')
  assert.equal(result.reason, 'configured')
})

test('零命中且无记忆且无配置场景时抛错，错误信息列出可选场景', () => {
  const { resolver } = resolverFor({ defaultScene: null })

  assert.throws(
    () => resolver.resolve('帮我看点东西', { session: { id: 'sess-none' } }),
    (error) => {
      assert.equal(error.name, 'SceneUnresolvedError')
      assert.equal(error.code, 'SCENE_UNRESOLVED', '错误码与服务端对齐，便于统一处置')
      assert.ok(error.message.includes('可选场景'), '必须提示可选场景')
      assert.ok(error.message.includes('timeliness-analysis'))
      assert.ok(error.message.includes('complaint-analysis'))
      assert.deepEqual(error.availableScenes.sort(), ['complaint-analysis', 'timeliness-analysis'])
      return true
    }
  )
})

test('形态不合法的规则被跳过并告警，不影响其余规则', () => {
  const { warns, logger } = createLogger()
  const normalized = normalizeIntentRules([
    { rule_id: 'no_profile', keywords: ['时效'], entities: [] },
    { rule_id: 'no_keywords', keywords: [], entities: [], profile: 'ghost' },
    null,
    TIMELINESS_RULE
  ])
  assert.equal(normalized.rules.length, 1, '只有形态合法的那条留下')
  assert.equal(normalized.rules[0].profile, 'timeliness-analysis')
  assert.equal(normalized.skipped, 3)

  const resolver = createSceneResolver({ rules: [null, TIMELINESS_RULE], defaultScene: null, logger })
  assert.ok(warns.length >= 1, '跳过的规则必须留下告警')
  assert.ok(warns[0].includes('意图规则'), '告警必须说明是意图规则的问题')
})

test('同分规则按声明顺序确定，结果可复现', () => {
  // 两条规则命中数完全相同：重复解析十次必须每次都给同一个场景。
  const ruleA = { rule_id: 'a', keywords: ['时效', '转运'], entities: [], score: 0.5, profile: 'scene-a' }
  const ruleB = { rule_id: 'b', keywords: ['滞留', '延误'], entities: [], score: 0.5, profile: 'scene-b' }
  const text = '时效、转运、滞留、延误 这四个词都出现了'

  const first = matchIntent(text, [ruleA, ruleB])
  for (let index = 0; index < 10; index += 1) {
    const again = matchIntent(text, [ruleA, ruleB])
    assert.equal(again.scene, first.scene, '同分时必须确定性收敛')
  }
  assert.equal(first.scene, 'scene-a', '声明更早的规则胜出')

  // 命中数更多的一方必须胜出，声明顺序不能压过证据。
  const stronger = matchIntent(text, [ruleB, { ...ruleA, keywords: ['时效', '转运', '延误'] }])
  assert.equal(stronger.hits, 3)
})

test('空任务不命中任何规则，也不抛错', () => {
  const { resolver } = resolverFor({ defaultScene: null })
  assert.equal(resolver.match(''), null)
  assert.equal(resolver.match('   '), null)
  assert.equal(matchIntent(undefined, []), null)
})

test('SceneUnresolvedError 截断过长任务文本', () => {
  const long = '这是一段没有任何业务关键词的超长任务文本'.repeat(10)
  const error = new SdkSceneUnresolvedError(long, ['a'])
  assert.ok(error.message.length < long.length, '错误信息不得原样贴上整段长文')
  assert.ok(error.message.includes('…'), '截断处要有省略号')
})
