/**
 * 场景解析接线的测试（scene-resolution）。
 *
 * 【要锁住的缺陷】
 * 改造前本宿主从配置里拿固定场景，多轮对话丢场景的缺陷原样存在：第三轮「那改善建议呢，
 * 按 SOP 该怎么做」不含任何关键词，服务端版解析会 Fail Closed。现在每轮执行前用本轮
 * 任务文本解析场景，判据是「命中即采用、零命中沿用上一次」。
 *
 * 【覆盖】
 *   1. 命中规则：resolved_by 必须是 intent_rules；
 *   2. 零命中沿用上一次：resolved_by 必须是 agent_default（账本口径同上）；
 *   3. 无记忆且无默认场景：抛 SceneUnresolvedError（不许静默用一个空场景跑）；
 *   4. 端到端多轮：同一运行时连续两轮，第二轮账本仍是第一轮的口径；
 *   5. 命中别的场景但取不到它的 Profile：告警并保持当前场景，账本记沿用；
 *   6. 命中别的场景且本地有缓存：按缓存切换，账本记 intent_rules。
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createProfileClient } from '../src/profile-client.js'
import { createClaudeRuntime } from '../src/runtime.js'
import { createSceneTracker } from '../src/scene-tracker.js'

/** 时效场景与客诉场景的两条意图规则（形状与真实 Profile 编译产物一致）。 */
const INTENT_RULES = [
  {
    rule_id: 'rule_timeliness',
    keywords: ['时效', '转运', '延误', '滞留'],
    entities: ['华南区域', '干线'],
    score: 0.95,
    profile: 'timeliness-analysis'
  },
  {
    rule_id: 'rule_complaint',
    keywords: ['客诉', '投诉', '工单'],
    entities: ['投诉工单'],
    score: 0.9,
    profile: 'complaint-analysis'
  }
]

/** 造一个临时目录，测试结束后删除。 */
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cep-claude-scene-'))
  return {
    dir,
    cacheDir: join(dir, 'profiles'),
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响断言结论。
      }
    }
  }
}

/** 构造一份最小但形态完整的 Profile。 */
function makeProfile(overrides) {
  const base = {
    schema_version: 1,
    profile_name: 'timeliness-analysis',
    spec_version: '1.0.0',
    spec_hash: 'sha256:bbac6db5b153cefc106b553163e2f2b19fdee9d47ddec5d6400ae3fb4dd5e58b',
    compiled_at: '2026-12-08T18:00:00+08:00',
    ttl_seconds: 300,
    stable_sections: [
      {
        section: 'role_and_constraints',
        content: '你是时效分析助手。回答必须带来源 URI。',
        source: 'prompt://cep/stable/role_and_constraints'
      }
    ],
    tools: [
      {
        name: 'query_metric',
        provider_id: 'metric_platform',
        kind: 'mcp',
        channel: 'mcp',
        channel_config: {
          transport: 'stdio',
          command: 'node',
          args: ['mcp-server/src/server.js'],
          root_hint: 'cep'
        },
        description: '查询权威指标定义与数值',
        constraints: { measure: '转运时效', definition_version: 'v2.3', valid_from: '2026-11-01' },
        authz: { scope: 'metric:read:sc', readonly: true }
      }
    ],
    providers: [],
    budget: { max_input: 12000, output_reserve: 2000, degrade_order: ['rag'] },
    policy: {},
    intent_rules: INTENT_RULES,
    turn_template: { content: '本轮问题：{task}' },
    fail_closed: { on_critical_missing: 'block' }
  }
  return Object.assign(base, overrides === undefined ? {} : overrides)
}

/** 造一条 system/init 消息（形如 SDK 的真实产物）。 */
function initMessage() {
  return {
    type: 'system',
    subtype: 'init',
    session_id: '00000000-0000-4000-8000-000000000001',
    model: 'claude-sonnet-4-5',
    apiKeySource: 'none',
    tools: ['mcp__metric_platform__query_metric'],
    mcp_servers: [{ name: 'metric_platform', status: 'connected', source: 'dynamic' }],
    cwd: '/tmp',
    slash_commands: [],
    output_style: 'default',
    skills: [],
    plugins: []
  }
}

/** 造一个 query 桩：产出 init 与 result 两条消息。 */
function makeQueryStub() {
  const calls = []
  const queryImpl = (params) => {
    calls.push(params)
    async function* generate() {
      yield initMessage()
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        duration_ms: 12,
        errors: [],
        permission_denials: []
      }
    }
    return generate()
  }
  return { queryImpl, calls }
}

/** 造一个按场景名返回 Profile 的客户端桩。 */
function makeProfileClientFor(profiles, cacheDir) {
  return createProfileClient({
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude-scene@sf',
    scopes: ['context.read', 'tool.read'],
    cacheDir,
    fetchImpl: async (url) => {
      const target = Object.keys(profiles).find((name) => String(url).includes(name))
      if (target === undefined) {
        return { status: 404, headers: {}, text: async () => '{"error":"no such scene"}' }
      }
      return {
        status: 200,
        headers: { etag: '"' + profiles[target].spec_hash + '"' },
        text: async () => JSON.stringify(profiles[target])
      }
    },
    now: () => Date.parse('2026-12-08T18:02:00+08:00'),
    logger: { info: () => {}, warn: () => {} }
  })
}

/** 组装一个收集告警日志的运行时。 */
function makeRuntime(temp, profileClient, queryStub, options) {
  const warnings = []
  const runtime = createClaudeRuntime({
    scene: 'timeliness-analysis',
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude-scene@sf',
    scopes: ['context.read', 'tool.read'],
    profileClient,
    claudeHome: temp.dir,
    queryImpl: queryStub.queryImpl,
    now: () => Date.parse('2026-12-08T18:04:00.123+08:00'),
    logger: {
      info: () => {},
      warn: (text) => warnings.push(String(text))
    }
  })
  return { runtime, warnings, settings: options }
}

/** 读一条账本记录。 */
function readRecord(path) {
  const raw = readFileSync(path, 'utf8')
  return JSON.parse(raw.trim().split('\n').pop())
}

test('用例 1：命中规则时 resolved_by 是 intent_rules', () => {
  const tracker = createSceneTracker({
    rules: INTENT_RULES,
    defaultScene: 'timeliness-analysis',
    logger: { info: () => {}, warn: () => {} }
  })
  const result = tracker.resolve('最近华南区域转运时效为什么下降？')

  assert.equal(result.scene, 'timeliness-analysis')
  assert.equal(result.matched, true)
  assert.equal(result.reason, 'intent_rules')
  assert.equal(result.resolvedBy, 'intent_rules')
})

test('用例 2：零命中沿用上一次场景，resolved_by 是 agent_default', () => {
  const tracker = createSceneTracker({
    rules: INTENT_RULES,
    defaultScene: 'timeliness-analysis',
    logger: { info: () => {}, warn: () => {} }
  })
  tracker.resolve('最近华南区域转运时效为什么下降？')

  // 这一句不含任何关键词与实体：每轮重新判一次就是改造前的 SCENE_UNRESOLVED。
  const second = tracker.resolve('那改善建议呢，按 SOP 该怎么做')
  assert.equal(second.matched, false)
  assert.equal(second.scene, 'timeliness-analysis', '必须沿用上一次成功解析的场景')
  assert.equal(second.reason, 'memory')
  assert.equal(second.resolvedBy, 'agent_default')
})

test('用例 3：无记忆且无默认场景时抛 SceneUnresolvedError', () => {
  const tracker = createSceneTracker({
    rules: [],
    defaultScene: null,
    logger: { info: () => {}, warn: () => {} }
  })
  assert.throws(
    () => tracker.resolve('帮我看点东西'),
    (error) => {
      assert.equal(error.name, 'SceneUnresolvedError')
      assert.equal(error.code, 'SCENE_UNRESOLVED', '错误码与服务端对齐，便于统一处置')
      assert.ok(error.message.includes('本地场景解析失败'), '错误文案必须说清是本地解析失败')
      return true
    }
  )
})

test('用例 4：同一运行时连续两轮，第二轮沿用第一轮的口径（端到端多轮）', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const client = makeProfileClientFor({ 'timeliness-analysis': profile }, temp.cacheDir)
    const stub = makeQueryStub()
    const built = makeRuntime(temp, client, stub)
    await built.runtime.mount()

    const first = await built.runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    const second = await built.runtime.runTurn({ prompt: '那改善建议呢，按 SOP 该怎么做' })

    const firstRecord = readRecord(first.ledgerPath)
    const secondRecord = readRecord(second.ledgerPath)

    assert.equal(firstRecord.profile, 'timeliness-analysis', '账本的 profile 字段就是本轮场景名')
    assert.equal(firstRecord.resolved_by, 'intent_rules', '第一轮命中规则')
    assert.equal(firstRecord.decisions.resolution.reason, 'intent_rules')

    assert.equal(secondRecord.profile, 'timeliness-analysis', '第二轮必须沿用第一轮的场景')
    assert.equal(secondRecord.resolved_by, 'agent_default', '沿用不是命中，账本口径必须区分')
    assert.equal(secondRecord.decisions.resolution.reason, 'memory')
    assert.equal(secondRecord.decisions.resolution.switch_blocked, false)
    assert.equal(secondRecord.profile, 'timeliness-analysis')
  } finally {
    temp.cleanup()
  }
})

test('用例 5：命中别的场景但本地无缓存时告警并保持当前场景', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const client = makeProfileClientFor({ 'timeliness-analysis': profile }, temp.cacheDir)
    const stub = makeQueryStub()
    const built = makeRuntime(temp, client, stub)
    await built.runtime.mount()

    const report = await built.runtime.runTurn({ prompt: '看看投诉工单的客诉根因' })
    const record = readRecord(report.ledgerPath)

    // 取不到目标场景的 Profile：不许静默重挂，账本必须体现「实际还在用旧口径」。
    assert.equal(record.profile, 'timeliness-analysis', '取不到 Profile 时保持当前场景')
    assert.equal(record.resolved_by, 'agent_default', '这一轮实际是沿用，不是命中')
    assert.equal(record.decisions.resolution.requested_scene, 'complaint-analysis')
    assert.equal(record.decisions.resolution.switch_blocked, true)
    assert.ok(
      built.warnings.some((text) => text.includes('不重挂')),
      '必须留下告警，不能静默按旧场景作答'
    )
  } finally {
    temp.cleanup()
  }
})

test('用例 6：命中别的场景且本地有缓存时按缓存切换', async () => {
  const temp = makeTempDir()
  try {
    const timeliness = makeProfile()
    const complaint = makeProfile({
      profile_name: 'complaint-analysis',
      spec_hash: 'sha256:ccac6db5b153cefc106b553163e2f2b19fdee9d47ddec5d6400ae3fb4dd5e58b',
      stable_sections: [
        {
          section: 'role_and_constraints',
          content: '你是客诉分析助手。回答必须带来源 URI。',
          source: 'prompt://cep/stable/role_and_constraints'
        }
      ]
    })
    const client = makeProfileClientFor(
      { 'timeliness-analysis': timeliness, 'complaint-analysis': complaint },
      temp.cacheDir
    )
    const stub = makeQueryStub()
    const built = makeRuntime(temp, client, stub)
    await built.runtime.mount()
    // 预热目标场景的缓存：模拟「该场景曾在本机取过一次 Profile」这个前置条件。
    await client.fetchProfile('complaint-analysis')

    const report = await built.runtime.runTurn({ prompt: '看看投诉工单的客诉根因' })
    const record = readRecord(report.ledgerPath)

    assert.equal(record.profile, 'complaint-analysis', '有缓存时按解析结果切换')
    assert.equal(record.resolved_by, 'intent_rules')
    assert.equal(record.decisions.resolution.switch_blocked, false)
    assert.equal(record.decisions.profile_source, 'cache', '口径来自本地缓存，账本要能看出')
    assert.ok(
      built.runtime.getSystemPrompt().includes('客诉分析助手'),
      'system prompt 必须真的换成目标场景的，否则只是账本换了名字'
    )
  } finally {
    temp.cleanup()
  }
})
