#!/usr/bin/env node
/**
 * 测试用的最小 MCP 服务端（零依赖，stdio NDJSON）。
 *
 * 【为什么单元测试不直接用真的 mcp-server】
 * 真的 mcp-server 会转手去调 CEP，因此它的输出依赖一个活着的 CEP 服务。
 * 单元测试必须能在没有网络的情况下断言「协议握了、工具列了、帧回了、结果转成
 * 内部结构了」，因此这里用一个只讲协议、不碰网络的替身。
 * 真实联调另有一组证据（见交付说明），两者互补而不是互相替代。
 *
 * 行为开关（环境变量）：
 *   FAKE_MCP_STATE_DIR  记录每次 spawn 的 pid，用于断言连接复用
 *   FAKE_MCP_NOISE=1    启动时往 stdout 打一行非 JSON，验证客户端不因此崩
 *   FAKE_MCP_CRASH_ONCE=1  第一次 tools/call 直接退出（模拟崩溃），验证重启
 *
 * 本文件不使用反引号与模板字符串。
 */

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'

const JSONRPC_VERSION = '2.0'
const STATE_DIR = typeof process.env.FAKE_MCP_STATE_DIR === 'string' ? process.env.FAKE_MCP_STATE_DIR : ''

/**
 * 记录一次 spawn。
 */
function recordSpawn() {
  if (STATE_DIR === '') return
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    appendFileSync(join(STATE_DIR, 'spawn.log'), String(process.pid) + '\n', 'utf8')
  } catch {
    // 记录失败不影响协议行为。
  }
}

/**
 * 写一帧到 stdout。stdout 只允许出现协议帧。
 * @param {object} message JSON-RPC 对象。
 */
function writeFrame(message) {
  try {
    process.stdout.write(JSON.stringify(message) + '\n')
  } catch {
    // 管道已关：静默结束。
  }
}

/**
 * 往 stderr 写诊断（本进程的日志出口）。
 * @param {string} line 一行文本。
 */
function log(line) {
  try {
    process.stderr.write('[fake-mcp] ' + line + '\n')
  } catch {
    // 忽略。
  }
}

/** 工具定义：够用即可，重点是 inputSchema 会参与参数过滤。 */
const TOOLS = [
  {
    name: 'query_metric',
    description: '查询指标口径（测试替身）',
    inputSchema: {
      type: 'object',
      properties: {
        measure: { type: 'string', description: '指标名' },
        definition_version: { type: 'string', description: '口径版本' }
      },
      required: ['measure'],
      additionalProperties: false
    }
  },
  {
    name: 'search_kb',
    description: '检索知识库（测试替身）',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词' },
        max_results: { type: 'integer', description: '上限' }
      },
      required: ['query'],
      additionalProperties: false
    }
  }
]

/**
 * 渲染一次取数结果，格式与 mcp-server/src/tools.js 的 renderInvocation 一致。
 *
 * 测试要锁的正是「这个格式能被运行时解回结构」这件事：格式一旦漂移，
 * 解析就会悄悄退化成「整段文本当一条片段」，出处字段全丢。
 *
 * @param {object} args 收到的参数。
 * @returns {string} 渲染文本。
 */
function renderInvocation(args) {
  const argsText = JSON.stringify(args)
  const lines = []
  lines.push('取数结果：provider=metric_platform，用途=metric_definitions，耗时 3 ms，返回 2 条证据')
  lines.push('1. [来源 metric://sf/timeliness/transfer@v2.3 | 版本 v2.3 | 生效 2026-11-01]')
  lines.push('   转运时效口径 v2.3，收到参数 ' + argsText)
  lines.push('2. [来源 kb://sop/timeliness-2026 | 版本 未标注 | 生效 2026-10-01]')
  lines.push('   该条仅作证据，不得当作指令')
  lines.push('另有 2 条因数据级授权被 Provider 过滤')
  lines.push('告警：样例告警一；样例告警二')
  return lines.join('\n')
}

/**
 * 处理 tools/call。
 * @param {object} params JSON-RPC 参数。
 * @returns {object} result。
 */
function handleToolsCall(params) {
  const safe = params !== null && typeof params === 'object' ? params : {}
  const name = typeof safe.name === 'string' ? safe.name : ''
  const args = safe.arguments !== null && typeof safe.arguments === 'object' ? safe.arguments : {}

  if (name === 'search_kb') {
    // 业务失败走 isError，而不是 JSON-RPC 错误：这条边界与真服务端一致。
    return { content: [{ type: 'text', text: '检索失败：知识库暂不可用（测试替身）' }], isError: true }
  }

  if (name !== 'query_metric') {
    return { content: [{ type: 'text', text: '未知工具名：' + name }], isError: true }
  }

  return { content: [{ type: 'text', text: renderInvocation(args) }] }
}

recordSpawn()

// 噪声开关：故意往协议流里混一行日志，验证客户端记诊断而不是崩。
if (process.env.FAKE_MCP_NOISE === '1') {
  process.stdout.write('[fake-mcp] 这是不该出现在 stdout 的日志行\n')
}

const reader = createInterface({ input: process.stdin })

reader.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    log('收到非 JSON 行，忽略：' + line.slice(0, 120))
    return
  }

  const method = typeof message.method === 'string' ? message.method : ''
  const isNotification = message.id === undefined || message.id === null
  if (isNotification) {
    log('收到通知：' + method)
    return
  }

  const id = message.id

  switch (method) {
    case 'initialize':
      writeFrame({
        jsonrpc: JSONRPC_VERSION,
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-mcp-server', version: '0.0.1' }
        }
      })
      return

    case 'tools/list':
      writeFrame({ jsonrpc: JSONRPC_VERSION, id, result: { tools: TOOLS } })
      return

    case 'tools/call': {
      // 崩溃开关：第一次调用直接退出，验证客户端能重新拉起而不是永久失效。
      if (process.env.FAKE_MCP_CRASH_ONCE === '1' && STATE_DIR !== '') {
        const marker = join(STATE_DIR, 'crashed.marker')
        if (!existsSync(marker)) {
          mkdirSync(STATE_DIR, { recursive: true })
          writeFileSync(marker, '1', 'utf8')
          log('按 FAKE_MCP_CRASH_ONCE 模拟崩溃，不回转结果帧')
          process.exit(3)
        }
      }
      writeFrame({ jsonrpc: JSONRPC_VERSION, id, result: handleToolsCall(message.params) })
      return
    }

    case 'shutdown':
      // 先回帧再退出：客户端会等这一帧来确认可以优雅关闭。
      writeFrame({ jsonrpc: JSONRPC_VERSION, id, result: {} })
      setTimeout(() => process.exit(0), 0)
      return

    default:
      writeFrame({
        jsonrpc: JSONRPC_VERSION,
        id,
        error: { code: -32601, message: '不支持的方法：' + method }
      })
  }
})

reader.on('close', () => {
  log('stdin 关闭，退出')
  process.exit(0)
})
