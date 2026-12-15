/**
 * 会话续跑接线的测试（session-resume）。
 *
 * 【要锁住的缺陷】
 * 改造前本宿主每轮都是一次全新的 query()：queryOptions 里没有 resume，构造出来的
 * session_id 只读进 evidence 就丢了。后果是「用户能连发消息」但这不叫对话——第二轮
 * 看不到第一轮说过的话，追问「刚才那个 3.2 天是怎么算的」必然答不上，只能靠 system
 * prompt 把口径重建一遍。Profile 的口径三键保证的是「不答错口径」，不是「接着上一句说」。
 *
 * 【覆盖】
 *   1. 首轮不带 resume，由 SDK 分配会话；
 *   2. 第二轮把第一轮拿到的 session_id 以 resume 传回去（真正的连续对话）；
 *   3. result 里的 session_id 优先于 init（续跑后 id 可能被 SDK 换掉）；
 *   4. freshSession 显式开新会话，不续上一轮；
 *   5. 切场景后会话被清空：下一轮不带 resume，不把旧场景的历史带进新场景；
 *   6. report.sessionId 与 getSessionId() 一致，调用方可拿去跨进程续跑。
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createProfileClient } from '../src/profile-client.js'
import { createClaudeRuntime } from '../src/runtime.js'

/** 两套默认目的场景规则，形状与真实 Profile 编译产物一致。 */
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

const SESSION_A = '11111111-1111-4111-8111-111111111111'
const SESSION_B = '22222222-2222-4222-8222-222222222222'

/** 造一个临时目录，测试结束后删除。 */
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cep-claude-session-'))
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
    spec_hash: 'sha256:ddac6db5b153cefc106b553163e2f2b19fdee9d47ddec5d6400ae3fb4dd5e58b',
    compiled_at: '2026-12-15T10:00:00+08:00',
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

/**
 * 造一个可配置会话标识的 query 桩。
 *
 * initSessionIds 与 resultSessionIds 按调用序号取值；某一位为 null 表示那条消息
 * 不带 session_id，用来验证「取不到就保留旧值」而不是把会话清空。
 */
function makeQueryStub(initSessionIds, resultSessionIds) {
  const calls = []
  const inits = Array.isArray(initSessionIds) ? initSessionIds : []
  const results = Array.isArray(resultSessionIds) ? resultSessionIds : []
  const queryImpl = (params) => {
    const index = calls.length
    calls.push(params)
    const initId = index < inits.length ? inits[index] : inits[inits.length - 1]
    const resultId = index < results.length ? results[index] : null
    async function* generate() {
      const init = {
        type: 'system',
        subtype: 'init',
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
      if (initId !== null) init.session_id = initId
      yield init
      const result = {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        duration_ms: 12,
        errors: [],
        permission_denials: []
      }
      if (resultId !== null) result.session_id = resultId
      yield result
    }
    return generate()
  }
  return { queryImpl, calls }
}

/** 造一个按场景名返回 Profile 的客户端桩。 */
function makeProfileClientFor(profiles, cacheDir) {
  return createProfileClient({
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude-session@sf',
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
    now: () => Date.parse('2026-12-15T10:02:00+08:00'),
    logger: { info: () => {}, warn: () => {} }
  })
}

/** 组装一个运行时。 */
function makeRuntime(temp, profileClient, queryStub) {
  return createClaudeRuntime({
    scene: 'timeliness-analysis',
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude-session@sf',
    scopes: ['context.read', 'tool.read'],
    profileClient,
    claudeHome: temp.dir,
    queryImpl: queryStub.queryImpl,
    now: () => Date.parse('2026-12-15T10:04:00.123+08:00'),
    logger: { info: () => {}, warn: () => {} }
  })
}

test('用例 1：首轮不带 resume，由 SDK 分配会话', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    const stub = makeQueryStub([SESSION_A], [SESSION_A])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()

    const report = await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })

    assert.equal(
      Object.hasOwn(stub.calls[0].options, 'resume'),
      false,
      '首轮没有可续的会话，不该传 resume 键'
    )
    assert.equal(report.sessionId, SESSION_A, '本轮拿到的会话标识必须交回调用方')
    assert.equal(runtime.getSessionId(), SESSION_A, 'getSessionId 与报告口径一致')
  } finally {
    temp.cleanup()
  }
})

test('用例 2：第二轮把第一轮的 session_id 以 resume 传回去（连续对话）', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    const stub = makeQueryStub([SESSION_A], [SESSION_A])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()

    await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    const second = await runtime.runTurn({ prompt: '刚才那个 3.2 天是怎么算的？' })

    assert.equal(
      stub.calls[1].options.resume,
      SESSION_A,
      '第二轮必须续上一轮的会话，否则模型看不到上一轮说过的话'
    )
    assert.equal(second.sessionId, SESSION_A)
    // 口径仍在，与「有没有历史」是两件事：后者靠 system prompt，前者靠 resume。
    assert.ok(
      runtime.getSystemPrompt().includes('v2.3'),
      '续跑不该把口径挤掉，system prompt 必须仍然自含口径三键'
    )
  } finally {
    temp.cleanup()
  }
})

test('用例 3：result 的 session_id 优先于 init', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    // 同一条消息里 init 与 result 给出不同的 id：续跑后 SDK 换 id 就是这个形态。
    const stub = makeQueryStub([SESSION_A], [SESSION_B])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()

    const first = await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    assert.equal(first.sessionId, SESSION_B, 'result 是收尾那条，最权威')

    await runtime.runTurn({ prompt: '那改善建议呢' })
    assert.equal(stub.calls[1].options.resume, SESSION_B, '下一轮续的是 result 给出的那个 id')
  } finally {
    temp.cleanup()
  }
})

test('用例 4：freshSession 显式开新会话，不续上一轮', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    const stub = makeQueryStub([SESSION_A], [SESSION_A, SESSION_B])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()

    await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    const isolated = await runtime.runTurn({ prompt: '换一个互不相关的问题', freshSession: true })

    assert.equal(
      Object.hasOwn(stub.calls[1].options, 'resume'),
      false,
      'freshSession 必须真的不传 resume，否则隔离是假的'
    )
    assert.equal(isolated.sessionId, SESSION_B, '新会话的 id 回写给调用方')
  } finally {
    temp.cleanup()
  }
})

test('用例 5：切场景后会话被清空，不把旧场景历史带进新场景', async () => {
  const temp = makeTempDir()
  try {
    const timeliness = makeProfile()
    const complaint = makeProfile({
      profile_name: 'complaint-analysis',
      spec_hash: 'sha256:eeac6db5b153cefc106b553163e2f2b19fdee9d47ddec5d6400ae3fb4dd5e58b',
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
    const stub = makeQueryStub([SESSION_A], [SESSION_A, SESSION_B, SESSION_B])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()
    // 预热目标场景缓存：模拟「该场景曾在本机取过一次 Profile」这个前置条件。
    await client.fetchProfile('complaint-analysis')

    await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    // 这一段命中客诉规则，会切场景。
    await runtime.runTurn({ prompt: '看看投诉工单的客诉根因' })

    assert.equal(
      Object.hasOwn(stub.calls[1].options, 'resume'),
      false,
      '切换的那一轮必须开新会话：旧场景的对话历史不能进新场景'
    )
    assert.ok(
      runtime.getSystemPrompt().includes('客诉分析助手'),
      '换场景必须真的换掉 system prompt，否则清空会话只是形式'
    )

    // 切完之后又能正常续：新场景的第二轮应当续新会话。
    await runtime.runTurn({ prompt: '那这类工单该怎么处置' })
    assert.equal(stub.calls[2].options.resume, SESSION_B, '切场景后的下一轮续新会话')
  } finally {
    temp.cleanup()
  }
})

test('用例 6：会话标识取不到时保留旧值，不把会话清空', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    // 第二轮 init 与 result 都不带 session_id：模拟异常收尾。
    const stub = makeQueryStub([SESSION_A, null], [SESSION_A, null])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()

    await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })
    const second = await runtime.runTurn({ prompt: '那改善建议呢' })

    assert.equal(second.sessionId, SESSION_A, '取不到就保留，不能拿空串把会话抹掉')
    await runtime.runTurn({ prompt: '继续' })
    assert.equal(stub.calls[2].options.resume, SESSION_A, '第三轮仍能接上第一轮的会话')
  } finally {
    temp.cleanup()
  }
})

test('用例 7：重新挂载会丢掉旧会话', async () => {
  const temp = makeTempDir()
  try {
    const client = makeProfileClientFor({ 'timeliness-analysis': makeProfile() }, temp.cacheDir)
    const stub = makeQueryStub([SESSION_A, SESSION_B], [SESSION_A, SESSION_B])
    const runtime = makeRuntime(temp, client, stub)
    await runtime.mount()
    await runtime.runTurn({ prompt: '最近华南区域转运时效为什么下降？' })

    // 重新挂载：可能换了一份 Profile，也可能换了 Provider 环境变量。
    await runtime.mount()
    await runtime.runTurn({ prompt: '那改善建议呢' })

    assert.equal(
      Object.hasOwn(stub.calls[1].options, 'resume'),
      false,
      '重新挂载后旧会话不再对应这套 system prompt 与白名单，必须丢掉'
    )
    assert.equal(runtime.getSessionId(), SESSION_B, '新会话已生效')
  } finally {
    temp.cleanup()
  }
})
