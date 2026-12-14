/**
 * 场景解析测试：锁住契约用例不覆盖的边界——纯函数性、入参不被改写、状态外置的记法。
 *
 * 为什么单独测这一层：契约用例（sdk/spec/cases/scene-resolution.json）锁的是对外语义与
 * 跨语言可比的那部分。但有三件事只能在这一层断言：
 *   ① 纯函数性——同一份输入两次调用得到逐字段相同的结果，实现里不许藏会话记忆；
 *   ② 入参不被改写——规则是 Profile 下发的配置资产，改一次就会污染后续所有轮次；
 *   ③ 适配器的记法——把结果里的 scene 存回 lastScene，第三轮零命中时仍能拿到同一场景，
 *      这正是本次改造要修的实测缺陷。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf,
  SceneUnresolvedError
} from '../src/index.js'

/** 一条与线上同形的意图规则（Profile 编译后的原文形态）。 */
function makeRule() {
  return {
    rule_id: 'rule_f923da3d3ce51e7f',
    keywords: ['时效', '转运', '延误', '滞留', '华南'],
    entities: ['华南区域', '转运中心', '干线'],
    score: 0.95,
    profile: 'timeliness-analysis'
  }
}

test('同一份输入两次调用得到逐字段相同的结果（实现里没有会话记忆）', () => {
  const input = { task: '华南区域转运时效下降', rules: [makeRule()] }
  const first = resolveScene(input)
  const second = resolveScene(input)
  assert.deepEqual(first, second)
})

test('不带 lastScene 时第二次调用仍然抛错：记忆不在实现里', () => {
  const rules = [makeRule()]
  assert.throws(() => resolveScene({ task: '那改善建议呢', rules }), SceneUnresolvedError)
  assert.throws(() => resolveScene({ task: '那改善建议呢', rules }), SceneUnresolvedError)
})

test('适配器把结果里的 scene 记回 lastScene，第三轮零命中仍是同一场景', () => {
  const rules = [makeRule()]
  // 第一轮：命中规则。
  const first = resolveScene({ task: '华南区域转运时效下降', rules })
  assert.equal(first.reason, 'intent_rules')
  let memory = first.scene
  // 第二轮：任务里没有业务名词，靠记忆兜底。
  const second = resolveScene({ task: '那改善建议呢，按 SOP 该怎么做', rules, lastScene: memory })
  assert.equal(second.reason, 'memory')
  assert.equal(second.scene, 'timeliness-analysis')
  memory = second.scene
  // 第三轮：仍然零命中，记忆必须还在（上一轮把同一个 scene 存回去也是合法写法）。
  const third = resolveScene({ task: '再往下说一层', rules, lastScene: memory })
  assert.equal(third.reason, 'memory')
  assert.equal(third.scene, 'timeliness-analysis')
})

test('零命中且无记忆无默认场景时抛 SceneUnresolvedError，带 code 与可选场景', () => {
  const rules = [makeRule(), { rule_id: 'rule_b', keywords: ['退款'], profile: 'refund-analysis' }]
  let caught = null
  try {
    resolveScene({ task: '无关任务', rules })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof SceneUnresolvedError)
  assert.ok(caught instanceof Error)
  assert.equal(caught.name, 'SceneUnresolvedError')
  assert.equal(caught.code, 'SCENE_UNRESOLVED')
  assert.equal(caught.allowContinue, false)
  assert.deepEqual(caught.availableScenes, ['timeliness-analysis', 'refund-analysis'])
  assert.equal(caught.task, '无关任务')
  assert.ok(caught.message.includes('可选场景：timeliness-analysis、refund-analysis。'))
})

test('错误信息里的任务按码点截断：emoji 不会被切成半个字符', () => {
  const rules = [makeRule()]
  const task = '🙂'.repeat(41)
  let caught = null
  try {
    resolveScene({ task, rules })
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== null)
  // 40 个码点加省略号；若按 UTF-16 码元切，40 个码元只够 20 个 emoji。
  assert.ok(caught.message.includes('任务「' + '🙂'.repeat(40) + '…」'))
})

test('resolveScene 不改写入参：规则数组与其中的词表原样保留', () => {
  const rules = [makeRule()]
  const snapshot = structuredClone(rules)
  resolveScene({ task: '华南区域转运时效下降', rules, lastScene: 'refund-analysis', defaultScene: 'x' })
  assert.deepEqual(rules, snapshot)
})

test('normalizeIntentRules 返回新数组与新词表：改结果不污染入参', () => {
  const rules = [makeRule()]
  const snapshot = structuredClone(rules)
  const normalized = normalizeIntentRules(rules)
  normalized.rules[0].keywords.push('被塞进来的词')
  normalized.rules.push({ ruleId: 'extra' })
  assert.deepEqual(rules, snapshot)
})

test('intentRulesOf 返回拷贝：调用方排序或改写不影响 Profile', () => {
  const profile = { intent_rules: [makeRule()] }
  const taken = intentRulesOf(profile)
  taken.reverse()
  taken.push({ rule_id: 'extra' })
  assert.equal(profile.intent_rules.length, 1)
  assert.equal(profile.intent_rules[0].rule_id, 'rule_f923da3d3ce51e7f')
})

test('matchIntent 的 keywords 与 entities 是命中词的新数组', () => {
  const rules = [makeRule()]
  const hit = matchIntent('华南区域转运时效下降', rules)
  hit.keywords.push('污染')
  hit.entities.push('污染')
  const again = matchIntent('华南区域转运时效下降', rules)
  assert.deepEqual(again.keywords, ['时效', '转运', '华南'])
  assert.deepEqual(again.entities, ['华南区域'])
})

test('score 缺失取 0，负数是有限数因此原样保留', () => {
  const normalized = normalizeIntentRules([
    { profile: 'a-scene', keywords: ['时效'] },
    { profile: 'b-scene', keywords: ['时效'], score: -2.5 }
  ])
  assert.equal(normalized.rules[0].score, 0)
  assert.equal(normalized.rules[1].score, -2.5)
  assert.equal(normalized.skipped, 0)
})

test('非字符串任务一律按空任务处理，不抛错', () => {
  const rules = [makeRule()]
  for (const task of [null, undefined, 42, true, {}, []]) {
    assert.equal(matchIntent(task, rules), null)
  }
})

test('空串关键词不会命中一切：归一化阶段就被丢掉', () => {
  const normalized = normalizeIntentRules([
    { profile: 'only-blank', keywords: ['', '   '], entities: [] }
  ])
  assert.deepEqual(normalized.rules, [])
  assert.equal(normalized.skipped, 1)
  assert.equal(matchIntent('任何任务文本', [{ profile: 'only-blank', keywords: [''] }]), null)
})

test('可选场景清单去重且保持声明顺序，默认场景排在最后', () => {
  const rules = [
    { profile: 'timeliness-analysis', keywords: ['时效'] },
    { profile: 'refund-analysis', keywords: ['退款'] },
    { profile: 'timeliness-analysis', keywords: ['转运'] }
  ]
  let caught = null
  try {
    resolveScene({ task: '无关任务', rules })
  } catch (error) {
    caught = error
  }
  assert.deepEqual(caught.availableScenes, ['timeliness-analysis', 'refund-analysis'])
})

test('lastScene 与 defaultScene 两侧空白被裁掉，返回的场景名不留空白', () => {
  const rules = [makeRule()]
  const fromMemory = resolveScene({ task: '无关任务', rules, lastScene: '  refund-analysis  ' })
  assert.equal(fromMemory.scene, 'refund-analysis')
  const fromDefault = resolveScene({ task: '无关任务', rules, defaultScene: '\ttimeliness-analysis\n' })
  assert.equal(fromDefault.scene, 'timeliness-analysis')
})

test('坏规则不占位：order 是归一化后的下标', () => {
  const rules = [
    null,
    { profile: '', keywords: ['时效'] },
    { rule_id: 'rule_ok', keywords: ['时效'], profile: 'timeliness-analysis' }
  ]
  const hit = matchIntent('时效', rules)
  assert.equal(hit.order, 0)
  assert.equal(hit.ruleId, 'rule_ok')
})
