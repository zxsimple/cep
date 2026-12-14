/**
 * MCP 通道测试：真子进程、真协议握手、连接复用、崩溃重拉、坏行容忍。
 *
 * 测试桩是一个最小的 stdio MCP 服务端（test/fixtures/mcp-fixture-server.mjs）。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import {
  createMcpChannel,
  shutdownAll,
  activeConnectionCount,
  parseEvidenceText,
  McpToolError
} from '../src/index.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-fixture-server.mjs', import.meta.url))

/**
 * 造一个指向测试桩的通道。
 * @param {object} env 额外环境变量。
 * @returns {object} 通道对象。
 */
function makeChannel(env) {
  return createMcpChannel({
    channelConfig: {
      transport: 'stdio',
      command: 'node',
      args: [FIXTURE],
      env: { FIXTURE_NOISE: '1', ...env }
    },
    nodeExecutable: process.execPath,
    providerEnv: { PATH: process.env.PATH === undefined ? '' : process.env.PATH },
    timeoutMs: 10000,
    shutdownTimeoutMs: 2000
  })
}

/**
 * 等一小段时间，让子进程的退出事件先到。
 * @param {number} ms 毫秒。
 * @returns {Promise<void>} 等待完成。
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test.after(async () => {
  await shutdownAll()
})

test('握手与列举工具：能在真子进程上完成 initialize 与 tools/list', async () => {
  const channel = makeChannel()
  const listed = await channel.listTools()
  assert.equal(Array.isArray(listed.tools), true)
  assert.equal(listed.tools[0].name, 'query_metric')
  assert.equal(listed.handshake.protocolVersion, '2024-11-05')
  await channel.close()
  assert.equal(activeConnectionCount(), 0)
})

test('stdout 里的非协议行只记诊断，不掀翻连接', async () => {
  const channel = makeChannel()
  const result = await channel.invoke('query_metric', { measure: '转运时效' })
  assert.equal(result.fragments.length, 1)
  assert.equal(result.diagnostics.badLines.length >= 1, true)
  await channel.close()
})

test('工具结果被解析成带来源的片段，声明性约束按 inputSchema 剔除', async () => {
  const channel = makeChannel()
  const result = await channel.invoke('query_metric', {
    measure: '转运时效',
    valid_from: '2026-11-01'
  })

  assert.equal(result.fragments[0].source_uri, 'km://sop/1')
  assert.equal(result.fragments[0].content.includes('转运时效口径正文'), true)
  assert.deepEqual(result.diagnostics.droppedArguments, ['valid_from'])
  assert.equal(result.warnings.includes('fixture 仅供测试'), true)
  await channel.close()
})

test('同一份服务端描述复用同一个子进程', async () => {
  const channel = makeChannel()
  const first = await channel.invoke('query_metric', { measure: 'A' })
  const second = await channel.invoke('query_metric', { measure: 'B' })

  assert.equal(first.diagnostics.spawns, 1)
  assert.equal(second.diagnostics.spawns, 1)
  assert.equal(first.diagnostics.pid, second.diagnostics.pid)
  await channel.close()
})

test('缺必填参数时不猜值，抛 McpToolError', async () => {
  const channel = makeChannel()
  await assert.rejects(
    channel.invoke('query_metric', {}),
    (error) => {
      assert.equal(error instanceof McpToolError, true)
      assert.equal(error.message.includes('缺少必填参数'), true)
      assert.equal(error.message.includes('measure'), true)
      return true
    }
  )
  await channel.close()
})

test('工具名不存在时点名服务端提供的工具', async () => {
  const channel = makeChannel()
  await assert.rejects(
    channel.invoke('no_such_tool', {}),
    (error) => {
      assert.equal(error instanceof McpToolError, true)
      assert.equal(error.message.includes('no_such_tool'), true)
      assert.equal(error.message.includes('query_metric'), true)
      return true
    }
  )
  await channel.close()
})

test('子进程中途退出后按需重新拉起（自愈而不是永久失效）', async () => {
  const channel = makeChannel({ FIXTURE_EXIT_AFTER_CALL: '1' })
  const first = await channel.invoke('query_metric', { measure: 'A' })
  assert.equal(first.diagnostics.spawns, 1)

  await sleep(150)

  const second = await channel.invoke('query_metric', { measure: 'B' })
  assert.equal(second.diagnostics.spawns, 2)
  assert.equal(second.fragments.length, 1)
  await channel.close()
})

test('证据文本解析：认得出块头与缩进正文，认不出时整段保留', () => {
  const parsed = parseEvidenceText(
    '取数结果：provider=fixture，用途=时效分析，耗时 3 ms，返回 1 条证据\n' +
      '1. [来源 km://sop/1 | 版本 v1 | 生效 2026-11-01]\n' +
      '   正文一\n' +
      '   正文二'
  )
  assert.equal(parsed.header.fragmentCount, 1)
  assert.equal(parsed.fragments.length, 1)
  assert.equal(parsed.fragments[0].source_uri, 'km://sop/1')
  assert.equal(parsed.fragments[0].content.includes('正文二'), true)

  const raw = parseEvidenceText('一段没有块头的文本')
  assert.equal(raw.fragments.length, 1)
  assert.equal(raw.fragments[0].content, '一段没有块头的文本')
})
