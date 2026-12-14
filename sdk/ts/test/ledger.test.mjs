/**
 * 账本测试：ts 精度与偏移、摘要自洽、JSONL 落盘、队列回传与重试边界。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildLedgerRecord,
  writeLedgerLine,
  createLedger,
  shanghaiIso,
  canonicalJson,
  contentDigest
} from '../src/index.js'

const PROFILE = {
  profile_name: 'timeliness-analysis',
  spec_version: '1.0.0',
  spec_hash: 'sha256:bbac6db5b153cefc106b553163e2f2b19fdee9d47ddec5d6400ae3fb4dd5e58b',
  stable_sections: [
    { section: 'role', content: '你是时效分析助手。', source: 's://role' },
    { section: 'empty_source', content: '正文。', source: '' }
  ],
  tools: [{ name: 'query_metric', constraints: { measure: '转运时效' }, authz: null }],
  budget: { max_input: 12000, output_reserve: 3000, degrade_order: ['optional_memory', 42] }
}

/**
 * 建一个临时账本根目录并在测试结束后清理。
 * @param {object} t node:test 的上下文。
 * @returns {string} 目录路径。
 */
function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cep-sdk-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('ts 用 +08:00；毫秒为零时不写小数部分，非零时精确到微秒', () => {
  assert.equal(shanghaiIso(1796726520000), '2026-12-08T18:42:00+08:00')
  assert.equal(shanghaiIso(1796726520123), '2026-12-08T18:42:00.123000+08:00')
})

test('摘要覆盖除 hash 与 ts 之外的全部字段，改 ts 不改 hash', () => {
  const base = {
    profile: PROFILE,
    scene: 'timeliness-analysis',
    principal: 'sub:u-cep@sf',
    resolvedBy: 'intent_rules',
    tools: PROFILE.tools,
    outcome: 'success',
    manifestId: 'manifest_fixture_1',
    bundleId: 'bundle_fixture_1',
    latency: { resolve: 12.3456, route: 8.0006, build: 3.14159 }
  }
  const early = buildLedgerRecord({ ...base, nowMs: 1796726520000 })
  const late = buildLedgerRecord({ ...base, nowMs: 1796726580000 })

  assert.notEqual(early.ts, late.ts)
  assert.equal(early.hash, late.hash)

  const stripped = {}
  for (const key of Object.keys(early)) {
    if (key === 'hash' || key === 'ts') continue
    stripped[key] = early[key]
  }
  assert.equal(early.hash, contentDigest(stripped))
  assert.equal(early.hash.startsWith('sha256:'), true)
  assert.equal(early.hash.length, 'sha256:'.length + 64)
})

test('字段归一化：空 source 落成 null、非对象 constraints 落成空对象、预算清单只留字符串', () => {
  const record = buildLedgerRecord({
    profile: PROFILE,
    scene: 'timeliness-analysis',
    principal: 'sub:u-cep@sf',
    tools: PROFILE.tools,
    outcome: 'success',
    manifestId: 'manifest_fixture_2',
    bundleId: 'bundle_fixture_2',
    nowMs: 1796726520000,
    latency: {}
  })

  assert.deepEqual(record.preloaded, [
    { section: 'role', source: 's://role', reason: 'stable' },
    { section: 'empty_source', source: null, reason: 'stable' }
  ])
  assert.deepEqual(record.tools_supplied, [
    { name: 'query_metric', constraints: { measure: '转运时效' }, authz: {} }
  ])
  assert.deepEqual(record.budget_declared.degrade_order, ['optional_memory'])
  assert.deepEqual(record.latency_ms, { resolve: 0, route: 0, build: 0, total: 0 })
  assert.equal(record.error, null)
  assert.deepEqual(record.decisions, {})
})

test('decisions 归一化：turns 驼峰转下划线，runtimeLabel 落成 runtime', () => {
  const record = buildLedgerRecord({
    profile: PROFILE,
    outcome: 'degraded',
    error: { code: 'provider_unavailable', kind: 'environment', message: '不可达' },
    decisions: { mount: { servers: ['metric_platform'] } },
    turns: { messages: 6, toolCalls: 3, toolResults: 3 },
    runtimeLabel: 'dsh',
    usage: { input_tokens: 10 },
    manifestId: 'manifest_fixture_3',
    bundleId: 'bundle_fixture_3',
    nowMs: 1796726520000
  })
  assert.deepEqual(record.decisions, {
    mount: { servers: ['metric_platform'] },
    turns: { messages: 6, tool_calls: 3, tool_results: 3 },
    runtime: 'dsh'
  })
  assert.deepEqual(record.runtime_usage, { input_tokens: 10 })
})

test('JSONL 落在 根目录/日期/manifest_id.jsonl，一行一条规范化 JSON', (t) => {
  const root = tempRoot(t)
  const record = buildLedgerRecord({
    profile: PROFILE,
    outcome: 'success',
    manifestId: 'manifest_fixture_4',
    bundleId: 'bundle_fixture_4',
    nowMs: 1796726520000
  })
  const target = writeLedgerLine(record, { root })

  assert.equal(target, join(root, '2026-12-08', 'manifest_fixture_4.jsonl'))
  assert.equal(existsSync(target), true)
  const lines = readFileSync(target, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(lines[0], canonicalJson(record))
  assert.equal(JSON.parse(lines[0]).manifest_id, 'manifest_fixture_4')
})

test('写盘缺 root 时拒绝：SDK 不猜落盘位置', () => {
  assert.throws(
    () => writeLedgerLine({ manifest_id: 'x', ts: '2026-12-08T18:42:00+08:00' }, {}),
    (error) => {
      assert.equal(error.name, 'TypeError')
      assert.equal(error.message.includes('root'), true)
      return true
    }
  )
})

test('账本记录先落盘再回传，回传成功后队列清空', async (t) => {
  const root = tempRoot(t)
  const uploaded = []
  const ledger = createLedger({
    root,
    autoFlush: false,
    principal: 'sub:u-cep@sf',
    upload: async (records, principal) => {
      uploaded.push({ records, principal })
      return { appended: records.length, skipped: 0 }
    }
  })

  const { record, path } = ledger.record({
    profile: PROFILE,
    outcome: 'success',
    manifestId: 'manifest_fixture_5',
    bundleId: 'bundle_fixture_5',
    nowMs: 1796726520000
  })

  assert.equal(existsSync(path), true)
  assert.equal(record.manifest_id, 'manifest_fixture_5')
  assert.equal(ledger.pendingCount(), 1)

  const result = await ledger.flush()
  assert.equal(result.appended, 1)
  assert.equal(result.pending, 0)
  assert.equal(ledger.pendingCount(), 0)
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].principal, 'sub:u-cep@sf')
  assert.equal(uploaded[0].records[0].manifest_id, 'manifest_fixture_5')

  const days = readdirSync(root)
  assert.deepEqual(days, ['2026-12-08'])
})

test('回传连续失败超过重试上限后停投并告警，本地文件仍在', async (t) => {
  const root = tempRoot(t)
  const warnings = []
  const ledger = createLedger({
    root,
    autoFlush: false,
    maxRetry: 2,
    logger: { info: () => {}, warn: (text) => warnings.push(text) },
    upload: async () => {
      throw new Error('network down')
    }
  })

  const { path } = ledger.record({
    profile: PROFILE,
    outcome: 'success',
    manifestId: 'manifest_fixture_6',
    bundleId: 'bundle_fixture_6',
    nowMs: 1796726520000
  })

  await ledger.flush()
  assert.equal(ledger.pendingCount(), 1)
  await ledger.flush()
  assert.equal(ledger.pendingCount(), 1)
  await ledger.flush()
  assert.equal(ledger.pendingCount(), 0)
  assert.equal(existsSync(path), true)
  assert.equal(warnings.some((text) => text.includes('停止重试')), true)
})
