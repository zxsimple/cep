/**
 * 适配器助手测试：白名单闸门、默认参数视图、工具结果取文本。
 *
 * 为什么单独测这一层：这三个函数是三个宿主共用的消费逻辑，任何一处退化都会同时影响
 * DSH、Claude 与 AgentScope。契约用例（sdk/spec/cases/shared-helpers.json）锁的是
 * 对外语义；这里补的是契约不覆盖的边界：入参不改计划、返回的是拷贝、数字与空白的处理，
 * 以及「块数组不能被序列化成 [object Object]」这条踩过三次的坑。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { isToolAllowed, toolArgumentView, extractToolResultText } from '../src/index.js'

/** 一个含全名白名单、拒绝清单与默认参数的最小计划。 */
function makePlan() {
  return {
    allowedTools: [
      'mcp__metric_platform__query_metric',
      'mcp__metric_platform__search_kb'
    ],
    deniedTools: ['Bash', 'Read'],
    toolArguments: {
      query_ontology: { domain: 'logistics/sc' },
      search_kb: { query: '{task}', max_results: 5 }
    }
  }
}

test('全名与裸名都放行，且返回最后一段裸名', () => {
  const plan = makePlan()
  const full = isToolAllowed(plan, 'mcp__metric_platform__query_metric')
  assert.equal(full.allowed, true)
  assert.equal(full.reason, '')
  assert.equal(full.bareName, 'query_metric')

  const bare = isToolAllowed(plan, 'search_kb')
  assert.equal(bare.allowed, true)
  assert.equal(bare.bareName, 'search_kb')
})

test('入参两侧的空白被裁掉，判定结果不受影响', () => {
  const plan = makePlan()
  const verdict = isToolAllowed(plan, '  mcp__metric_platform__query_metric  ')
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.bareName, 'query_metric')
})

test('不同 server 上的同名工具不放行：全名必须精确命中', () => {
  const verdict = isToolAllowed(makePlan(), 'mcp__other__query_metric')
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.bareName, 'query_metric')
  assert.ok(verdict.reason.includes('mcp__other__query_metric'))
})

test('deniedTools 优先于 allowedTools，且全名与裸名互相匹配', () => {
  const plan = {
    allowedTools: ['mcp__metric_platform__query_metric'],
    deniedTools: ['mcp__metric_platform__query_metric']
  }
  // 宿主给裸名，拒绝清单写全名。
  const bare = isToolAllowed(plan, 'query_metric')
  assert.equal(bare.allowed, false)
  assert.ok(bare.reason.includes('deniedTools'))

  // 宿主给全名，拒绝清单写裸名。
  const full = isToolAllowed({ ...plan, deniedTools: ['query_metric'] }, 'mcp__metric_platform__query_metric')
  assert.equal(full.allowed, false)
  assert.ok(full.reason.includes('显式拒绝优先于白名单'))
})

test('不在白名单时 reason 必须可操作：指出找 CEP 改 Profile，而不是改适配器', () => {
  const verdict = isToolAllowed(makePlan(), 'mcp__metric_platform__query_metric_extra')
  assert.equal(verdict.allowed, false)
  assert.ok(verdict.reason.includes('默认拒绝，不得调用'))
  assert.ok(verdict.reason.includes('CEP'))
  assert.ok(verdict.reason.includes('Profile 的 tools'))
  assert.ok(verdict.reason.includes('重新下发'))
})

test('空计划与 null 计划都按默认拒绝，不抛错', () => {
  for (const plan of [{}, null, { allowedTools: [] }]) {
    const verdict = isToolAllowed(plan, 'query_metric')
    assert.equal(verdict.allowed, false, JSON.stringify(plan) + ' 不应放行')
    assert.equal(verdict.bareName, 'query_metric')
  }
})

test('非字符串与空白工具名按空名拒绝，不抛错', () => {
  for (const toolName of ['', '   ', null, 42, undefined]) {
    const verdict = isToolAllowed(makePlan(), toolName)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.bareName, '')
    assert.ok(verdict.reason.includes('工具名为空'))
  }
})

test('服务名自带 __ 指纹时，裸名取最后一个 __ 之后的部分', () => {
  const plan = { allowedTools: ['mcp__a_b__cafa3589__tool_b'] }
  const verdict = isToolAllowed(plan, 'mcp__a_b__cafa3589__tool_b')
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.bareName, 'tool_b')
})

test('判定过程不改写接入计划', () => {
  const plan = makePlan()
  const before = JSON.stringify(plan)
  isToolAllowed(plan, 'mcp__metric_platform__query_metric')
  isToolAllowed(plan, 'not_declared')
  assert.equal(JSON.stringify(plan), before)
})

test('默认参数视图：全名与裸名取到同一份，且键与值逐字保留', () => {
  const plan = makePlan()
  const byFull = toolArgumentView(plan, 'mcp__metric_platform__search_kb')
  const byBare = toolArgumentView(plan, 'search_kb')
  assert.deepEqual(byFull, {
    name: 'search_kb',
    argument_defaults: { query: '{task}', max_results: 5 }
  })
  assert.deepEqual(byBare, byFull)
})

test('默认参数视图返回拷贝：调用方改写结果不会污染接入计划', () => {
  const plan = makePlan()
  const view = toolArgumentView(plan, 'query_ontology')
  view.argument_defaults.domain = 'logistics/global'
  assert.equal(plan.toolArguments.query_ontology.domain, 'logistics/sc')
})

test('默认参数表里没有或不是对象时返回空默认参数，不抛错', () => {
  const plan = { toolArguments: { broken: 'not-an-object' } }
  assert.deepEqual(toolArgumentView(plan, 'broken'), { name: 'broken', argument_defaults: {} })
  assert.deepEqual(toolArgumentView(plan, 'absent'), { name: 'absent', argument_defaults: {} })
  assert.deepEqual(toolArgumentView(null, 'mcp__x__query_metric'), {
    name: 'query_metric',
    argument_defaults: {}
  })
})

test('取文本：块数组只取 type 为 text 的项，按顺序换行拼接', () => {
  const text = extractToolResultText([
    { type: 'text', text: '第一块' },
    { type: 'image', source: { type: 'base64', data: 'AAAA' } },
    { type: 'text', text: '第二块' },
    { type: 'text', text: '' }
  ])
  assert.equal(text, '第一块\n第二块')
  assert.equal(text.includes('[object Object]'), false, '不得把块序列化成对象字符串')
})

test('取文本：嵌套 content 与 output 都能取到，多层嵌套也成立', () => {
  assert.equal(
    extractToolResultText({ content: [{ type: 'text', text: '内容块文本' }] }),
    '内容块文本'
  )
  assert.equal(
    extractToolResultText({ output: [{ type: 'text', text: '输出块文本' }] }),
    '输出块文本'
  )
  assert.equal(
    extractToolResultText({ content: { output: [{ type: 'text', text: '深层文本' }] } }),
    '深层文本'
  )
})

test('取文本：对象上的 text 优先于 content，且 DSH 的 {text} 直接可用', () => {
  assert.equal(extractToolResultText({ text: '优先文本', content: '被忽略' }), '优先文本')
  assert.equal(extractToolResultText({ text: 'DSH 返回值' }), 'DSH 返回值')
})

test('取文本：字符串原样返回，不裁剪空白', () => {
  const raw = '  前后有空白\n第二行  '
  assert.equal(extractToolResultText(raw), raw)
  assert.equal(extractToolResultText(''), '')
})

test('取文本：null、undefined、空数组、无文本对象都返回空串，不抛错', () => {
  for (const value of [null, undefined, [], {}, { type: 'tool_result' }, { image: 'x' }]) {
    assert.equal(extractToolResultText(value), '', JSON.stringify(value) + ' 应取不到文本')
  }
})

test('取文本：数字与布尔转成可读文本，不当作「没有内容」', () => {
  assert.equal(extractToolResultText(0), '0')
  assert.equal(extractToolResultText(42), '42')
  assert.equal(extractToolResultText(false), 'false')
})

test('取文本：数组里的裸字符串也计入，非文本对象一律跳过', () => {
  assert.equal(
    extractToolResultText(['裸字符串', { type: 'text', text: '块文本' }, { text: '缺 type' }, null]),
    '裸字符串\n块文本'
  )
})
