/**
 * 消息摘要的显示正确性。
 *
 * 为什么单独测这一层：摘要不是内部逻辑，它是使用者看演示时唯一的信息来源。
 * 摘要错了，人会据此得出完全错误的结论——曾经真实发生过：tool_result 的
 * content 是内容块数组，而摘要只按字符串取长度，于是显示成「工具结果，长度=0」，
 * 使用者据此判断「工具根本没有被调用」。实际工具调用了、也返回了 203 字节证据，
 * 只是摘要没把它算出来。
 *
 * 所以这里锁的不是「摘要好不好看」，而是「摘要会不会说谎」。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { summarizeMessage } from '../src/index.js'

/** 造一条 user 角色的 tool_result 消息。 */
function toolResultMessage(content, isError) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content, is_error: isError === true }]
    }
  }
}

test('tool_result 的 content 是字符串时，长度按真实字符数计且正文完整进 body', () => {
  const text = '取数结果：返回 1 条证据'
  const summary = summarizeMessage(toolResultMessage(text))
  assert.match(summary.summary, new RegExp('长度=' + String(text.length)))
  // 正文不截断：演示要能让人看到证据原文，而不是一句「取到了」。
  assert.equal(summary.body, text)
})

test('tool_result 的 content 是内容块数组时，长度不得为 0', () => {
  // 这是真实缺陷的现场：MCP 工具返回的是 [{type:'text', text:'...'}]，
  // 旧实现只认字符串，数组一律算 0，显示成「工具结果，长度=0」。
  const content = [
    { type: 'text', text: '取数结果：provider=metric_platform，返回 1 条证据' },
    { type: 'text', text: '来源 metric://sf/timeliness/transfer@v2.3' }
  ]

  const summary = summarizeMessage(toolResultMessage(content))
  assert.doesNotMatch(summary.summary, /长度=0\b/, '数组形态被算成 0 长度：' + summary.summary)
  assert.match(summary.summary, /长度=[1-9][0-9]*/)
  // 多块内容必须拼接，不能只取第一块。
  assert.match(summary.body, /metric_platform/)
  assert.match(summary.body, /metric:\/\/sf\/timeliness/)
})

test('tool_result 的 content 是嵌套对象时也能取到文本', () => {
  const content = { content: [{ type: 'text', text: '嵌套形态的证据文本' }] }
  const summary = summarizeMessage(toolResultMessage(content))
  assert.match(summary.summary, /长度=[1-9][0-9]*/)
  assert.equal(summary.body, '嵌套形态的证据文本')
})

test('tool_result 确实是空内容时如实显示 0，不编造摘要', () => {
  // 反向探针：修完「数组算 0」之后，不能把所有结果都算成非零。
  // 真空结果必须仍然是 0，且不带摘要——否则「有数据」和「没数据」就分不出来了。
  const summary = summarizeMessage(toolResultMessage(''))
  assert.match(summary.summary, /长度=0/)
  assert.equal(summary.body, '', '空结果不得编造正文')
})

test('失败的 tool_result 带失败标记', () => {
  const summary = summarizeMessage(toolResultMessage('检索失败：知识库暂不可用', true))
  assert.match(summary.summary, /失败/)
})

test('长内容完整保留在 body，summary 仍保持单行', () => {
  // 语义变更：旧实现把长内容截断成 90 字单行摘要，演示因此看不到证据全文。
  // 现在 summary 只放「多长」这类索引信息（必须单行，否则逐行输出会错位），
  // 正文完整进 body，由演示缩进打印。
  const long = '第一行\n第二行\t带制表符\n' + '很长的内容'.repeat(50)
  const summary = summarizeMessage(toolResultMessage(long))

  assert.doesNotMatch(summary.summary, /\n/, 'summary 里不得含换行，否则演示的逐行输出会错位')
  assert.equal(summary.body, long, '正文必须完整保留，不得截断')
  // 断言「等于原文」已经足以证明没压缩；这里再钉一个下界，
  // 防的是有人把正文换成摘要后仍然相等（例如两边都截断到同一长度）。
  assert.ok(
    summary.body.length >= long.length,
    '正文被压缩了：原文 ' + String(long.length) + ' 字，实际 ' + String(summary.body.length) + ' 字'
  )
})

test('文本段与思考段都不省略正文', () => {
  // 演示的价值在于让人看到模型到底说了什么、为什么这么选。
  // 旧实现把文本截到 120 字、思考段写成「（已省略正文）」，等于剪掉证据链。
  const textBlock = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先确认口径版本，再决定查哪个域。' },
        { type: 'text', text: '依据 metric://sf/timeliness/transfer@v2.3，v2.3 自 2026-11-01 生效。' }
      ]
    }
  }

  const summary = summarizeMessage(textBlock)
  assert.match(summary.body, /先确认口径版本/, '思考正文不得被省略')
  assert.match(summary.body, /metric:\/\/sf\/timeliness/, '文本正文不得被截断')
  assert.doesNotMatch(summary.summary, /省略正文/)
})

test('工具入参在 summary 里给出完整 JSON，不截断', () => {
  const toolUse = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          name: 'mcp__metric_platform__query_metric',
          input: { measure: '转运时效', definition_version: 'v2.3' }
        }
      ]
    }
  }

  const summary = summarizeMessage(toolUse)
  // 口径版本是「模型有没有正确传参」的直接证据，不能在显示层丢掉。
  assert.match(summary.summary, /definition_version/)
  assert.match(summary.summary, /v2\.3/)
  assert.doesNotMatch(summary.summary, /\n/)
})
