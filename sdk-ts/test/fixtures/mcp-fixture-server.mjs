/**
 * 测试用 MCP 服务端（stdio，NDJSON 协议）。
 *
 * 只实现客户端真正会用到的方法：initialize、tools/list、tools/call、ping、shutdown。
 * 通过环境变量制造两种现实里的故障：
 *   FIXTURE_NOISE=1           启动时往 stdout 打一行非 JSON 日志（第三方服务端的常见错误）
 *   FIXTURE_EXIT_AFTER_CALL=1 第一次 tools/call 之后自行退出（验证崩溃重拉）
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import { createInterface } from 'node:readline'

const NOISE = process.env.FIXTURE_NOISE === '1'
if (NOISE) process.stdout.write('fixture 启动中，这一行不是 JSON\n')

const TOOL = {
  name: 'query_metric',
  description: '查询指标（测试桩）',
  inputSchema: {
    type: 'object',
    properties: {
      measure: { type: 'string' },
      definition_version: { type: 'string' }
    },
    required: ['measure'],
    additionalProperties: false
  }
}

/**
 * 模拟服务端渲染的证据文本（与真实 mcp-server 的格式一致）。
 * @param {string} measure 指标名。
 * @returns {string} 证据文本。
 */
function evidence(measure) {
  return [
    '取数结果：provider=fixture，用途=时效分析，耗时 3 ms，返回 1 条证据',
    '1. [来源 km://sop/1 | 版本 v1 | 生效 2026-11-01]',
    '   转运时效口径正文：' + measure,
    '告警：fixture 仅供测试'
  ].join('\n')
}

/**
 * 写一帧响应。
 * @param {unknown} id 请求 id。
 * @param {object} result 响应结果。
 * @returns {void}
 */
function respond(id, result) {
  if (id === undefined || id === null) return
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

const reader = createInterface({ input: process.stdin })
reader.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (typeof message.method !== 'string') return
  const id = message.id

  if (message.method === 'notifications/initialized') return
  if (message.method === 'shutdown') {
    respond(id, {})
    setTimeout(() => process.exit(0), 5)
    return
  }
  if (message.method === 'ping') {
    respond(id, {})
    return
  }
  if (message.method === 'initialize') {
    respond(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'fixture', version: '0.0.1' }
    })
    return
  }
  if (message.method === 'tools/list') {
    respond(id, { tools: [TOOL] })
    return
  }
  if (message.method === 'tools/call') {
    const params = message.params === undefined ? {} : message.params
    const name = params.name
    const args = params.arguments === undefined ? {} : params.arguments
    if (name !== 'query_metric') {
      respond(id, { isError: true, content: [{ type: 'text', text: '没有这个工具：' + String(name) }] })
      return
    }
    respond(id, { content: [{ type: 'text', text: evidence(String(args.measure)) }] })
    if (process.env.FIXTURE_EXIT_AFTER_CALL === '1') {
      setTimeout(() => process.exit(0), 5)
    }
    return
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: '方法不存在：' + message.method } }) + '\n'
  )
})
