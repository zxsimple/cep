/**
 * 运行时与账本的测试（runtime-ledger）。
 *
 * 覆盖范围：工具白名单（四层防御的落点）、未声明工具被拒、账本格式与摘要、
 * 失败归类（环境不足 vs 运行错误）、解耦自检。
 *
 * 这里刻意不启动真实的 Claude CLI：CLI 的行为由 SDK 保证，测试要守住的是本运行时
 * 对 SDK 的用法与自己的判定逻辑。真实子进程的证据由 scripts/demo.mjs 提供（它会
 * 打印 system/init）。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildPermissionOptions, DEFAULT_DENIED_TOOLS } from '../src/mcp-mount.js'
import { buildManifestRecord, contentDigest } from '../src/manifest-ledger.js'
import { createProfileClient } from '../src/profile-client.js'
import {
  classifyTurnFailure,
  createClaudeRuntime,
  EnvironmentInsufficientError,
  RuntimeFailure
} from '../src/runtime.js'

/** 造一个临时目录，测试结束后删除。 */
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cep-claude-rt-'))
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
      },
      {
        name: 'search_kb',
        provider_id: 'metric_platform',
        kind: 'mcp',
        channel: 'mcp',
        channel_config: {
          transport: 'stdio',
          command: 'node',
          args: ['mcp-server/src/server.js'],
          root_hint: 'cep'
        },
        description: '检索 SOP 与历史案例',
        constraints: { max_results: 5, require_source_uri: true },
        authz: { scope: 'rag:read:kb', readonly: true }
      }
    ],
    providers: [],
    budget: { max_input: 12000, output_reserve: 2000, degrade_order: ['rag'] },
    policy: {},
    intent_rules: [],
    turn_template: { content: '本轮问题：{task}' },
    fail_closed: { on_critical_missing: 'block' }
  }
  return Object.assign(base, overrides === undefined ? {} : overrides)
}

/** 造一个返回固定 Profile 的 Profile 客户端。 */
function makeProfileClient(profile, cacheDir) {
  let hit = 0
  const client = createProfileClient({
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude@sf',
    scopes: ['context.read', 'tool.read'],
    cacheDir,
    fetchImpl: async () => {
      hit += 1
      return {
        status: 200,
        headers: { etag: '"' + profile.spec_hash + '"' },
        text: async () => JSON.stringify(profile)
      }
    },
    now: () => Date.parse('2026-12-08T18:02:00+08:00'),
    logger: { info: () => {}, warn: () => {} }
  })
  return { client, hits: () => hit }
}

/** 造一条 system/init 消息（形如 SDK 的真实产物）。 */
function initMessage(overrides) {
  return Object.assign(
    {
      type: 'system',
      subtype: 'init',
      session_id: '00000000-0000-4000-8000-000000000001',
      model: 'claude-sonnet-4-5',
      apiKeySource: 'none',
      tools: ['mcp__metric_platform__query_metric', 'mcp__metric_platform__search_kb'],
      mcp_servers: [{ name: 'metric_platform', status: 'connected', source: 'dynamic' }],
      cwd: '/tmp',
      slash_commands: [],
      output_style: 'default',
      skills: [],
      plugins: []
    },
    overrides === undefined ? {} : overrides
  )
}

/**
 * 造一个 query 桩：按给定消息序列产出，并在结束时按需抛错。
 *
 * 为什么要在序列结束后才抛：真实 SDK 的行为就是这样——先产出 init、assistant、
 * result，然后在生成器收尾时抛出「返回了错误结果」。照着真实时序造桩，
 * 才能验证「init 证据已拿到但这一轮失败」这个组合确实被正确处理。
 */
function makeQueryStub(messages, errorAtEnd) {
  const calls = []
  const queryImpl = (params) => {
    calls.push(params)
    async function* generate() {
      for (const message of messages) yield message
      if (errorAtEnd !== null && errorAtEnd !== undefined) throw errorAtEnd
    }
    return generate()
  }
  return { queryImpl, calls }
}

/** 组装一个可用于 runTurn 的运行时。 */
function makeRuntime(temp, profile, queryStub) {
  const stub = makeProfileClient(profile, temp.cacheDir)
  const runtime = createClaudeRuntime({
    scene: 'timeliness-analysis',
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude@sf',
    scopes: ['context.read', 'tool.read'],
    profileClient: stub.client,
    claudeHome: temp.dir,
    queryImpl: queryStub.queryImpl,
    // 时钟带毫秒：账本 ts 的微秒位要有非零值可观察（DECISIONS D6）。
    now: () => Date.parse('2026-12-08T18:04:00.123+08:00')
  })
  return { runtime, profileClient: stub.client, hits: stub.hits }
}

test('用例 14：工具白名单只含 Profile 声明的工具，且宿主自带工具被整体移除', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const stub = makeQueryStub([initMessage()], null)
    const built = makeRuntime(temp, profile, stub)
    await built.runtime.mount()
    const plan = built.runtime.getMountPlan()
    const permission = buildPermissionOptions(plan)

    assert.deepEqual(permission.allowedTools, [
      'mcp__metric_platform__query_metric',
      'mcp__metric_platform__search_kb'
    ])
    assert.deepEqual(permission.tools, [], '空数组表示禁用全部宿主自带工具')
    assert.equal(permission.permissionMode, 'dontAsk', '无人值守形态：不问，未预授权即拒绝')
    for (const name of ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'WebFetch']) {
      assert.ok(permission.disallowedTools.includes(name), name + ' 必须出现在显式拒绝清单里')
    }

    // 再走一遍真实 runTurn，确认传给 SDK 的选项确实是这一套。
    await built.runtime.runTurn({ prompt: '核验口径来源' })
    const options = stub.calls[0].options
    assert.deepEqual(options.allowedTools, permission.allowedTools)
    assert.deepEqual(options.tools, [])
    assert.deepEqual(options.settingSources, [], '必须隔离宿主用户设置，否则白名单可被绕过')
    assert.deepEqual(Object.keys(options.mcpServers), ['metric_platform'])
  } finally {
    temp.cleanup()
  }
})

test('用例 15：canUseTool 放行已声明工具、拒绝未声明工具', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const built = makeRuntime(temp, profile, makeQueryStub([], null))
    await built.runtime.mount()
    const permission = buildPermissionOptions(built.runtime.getMountPlan())

    const allowed = await permission.canUseTool('mcp__metric_platform__query_metric', { measure: '转运时效' })
    assert.equal(allowed.behavior, 'allow')
    assert.deepEqual(allowed.updatedInput, { measure: '转运时效' })

    const denied = await permission.canUseTool('Bash', { command: 'rm -rf /' })
    assert.equal(denied.behavior, 'deny')
    assert.ok(denied.message.includes('Bash'))
    // Bash 同时不在白名单且落在 deniedTools 里，闸门按「显式拒绝更硬」报后者：
    // 文案必须说清是显式拒绝，而不是含糊的「不允许」，否则排查时会去找错清单。
    assert.ok(denied.message.includes('deniedTools 显式拒绝清单里'))
    assert.ok(denied.message.includes('不得调用'))
    assert.equal(permission.decisions.length, 1, '拒绝必须留痕，供账本与排查')

    const stray = await permission.canUseTool('mcp__metric_platform__drop_table', {})
    assert.equal(stray.behavior, 'deny', 'MCP server 上多出来的工具同样要被拒')
  } finally {
    temp.cleanup()
  }
})

test('用例 16：无凭据时归类为「环境不足」（退出码 2），不是运行错误', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const vendorError = new Error('Claude Code returned an error result: Not logged in · Please run /login')
    const stub = makeQueryStub(
      [
        initMessage(),
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
          parent_tool_use_id: null,
          error: 'authentication_failed',
          uuid: '00000000-0000-4000-8000-000000000002',
          session_id: '00000000-0000-4000-8000-000000000001'
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          num_turns: 1,
          duration_ms: 40,
          errors: [],
          permission_denials: []
        }
      ],
      vendorError
    )
    const built = makeRuntime(temp, profile, stub)
    await built.runtime.mount()

    await assert.rejects(
      () => built.runtime.runTurn({ prompt: '核验口径来源' }),
      (error) => {
        assert.ok(error instanceof EnvironmentInsufficientError, '必须是环境不足这一子类')
        assert.ok(!(error instanceof RuntimeFailure))
        assert.equal(error.kind, 'environment')
        assert.equal(error.details.code, 'authentication_failed')
        assert.ok(error.message.includes('ANTHROPIC_API_KEY'), '必须给出补全方法')
        assert.ok(error.message.includes('ANTHROPIC_BASE_URL'))
        // 就绪判据与「有没有答出来」分开：无凭据时也算就绪。
        assert.equal(error.details.report.ready, true)
        assert.equal(error.details.report.evidence.mcpServers[0].status, 'connected')
        return true
      }
    )
  } finally {
    temp.cleanup()
  }
})

test('用例 17：maxTurns 用尽归为运行策略（degraded），不冒充环境不足', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const stub = makeQueryStub(
      [
        initMessage({ apiKeySource: 'ANTHROPIC_API_KEY', mcp_servers: [{ name: 'metric_platform', status: 'connected' }] }),
        {
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          num_turns: 4,
          duration_ms: 900,
          errors: [],
          permission_denials: []
        }
      ],
      null
    )
    const built = makeRuntime(temp, profile, stub)
    await built.runtime.mount()
    const report = await built.runtime.runTurn({ prompt: '查一下转运时效', maxTurns: 4 })

    assert.equal(report.outcome, 'degraded')
    assert.equal(report.exitCode, 1)
    assert.equal(report.classification.code, 'max_turns')
    assert.equal(report.ready, true)
  } finally {
    temp.cleanup()
  }
})

test('用例 18：账本写入格式与线上 Manifest 一致，摘要可复算', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const stub = makeQueryStub(
      [
        initMessage(),
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          parent_tool_use_id: null,
          uuid: '00000000-0000-4000-8000-000000000003',
          session_id: '00000000-0000-4000-8000-000000000001'
        },
        { type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 12, errors: [], permission_denials: [] }
      ],
      null
    )
    const built = makeRuntime(temp, profile, stub)
    await built.runtime.mount()
    const report = await built.runtime.runTurn({ prompt: '核验口径来源' })

    assert.ok(report.ledgerPath !== null, '账本必须落盘')
    const raw = readFileSync(report.ledgerPath, 'utf8')
    assert.ok(raw.endsWith('\n'), '一行一条 JSON，末尾必须有换行')
    assert.equal(raw.trim().split('\n').length, 1, '本轮只应写一条记录')

    const record = JSON.parse(raw.trim())
    for (const key of [
      'manifest_id',
      'bundle_id',
      'spec_version',
      'profile',
      'principal_ref',
      'resolved_by',
      'preloaded',
      'tools_supplied',
      'decisions',
      'conflicts',
      'dropped',
      'budget_declared',
      'runtime_usage',
      'latency_ms',
      'outcome',
      'error',
      'hash',
      'ts'
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(record, key), '账本缺字段：' + key)
    }
    assert.equal(record.spec_version, '1.0.0')
    assert.equal(record.profile, 'timeliness-analysis')
    assert.equal(record.outcome, 'success')
    assert.equal(record.error, null)
    assert.equal(record.budget_declared.max_input, 12000)
    assert.equal(record.tools_supplied.length, 2)
    assert.equal(record.preloaded[0].section, 'role_and_constraints')
    assert.equal(record.decisions.profile_source, 'network')
    assert.equal(record.decisions.mount.servers[0], 'metric_platform')
    assert.match(record.hash, /^sha256:[0-9a-f]{64}$/)
    assert.equal(record.hash, contentDigest(record), '摘要必须可复算：先剔除 hash 与 ts 再算')
    // DECISIONS D6：账本 ts 精度到微秒（审计凭证不能同秒并列）。这里的测试时钟刻意
    // 带毫秒，否则微秒位恒为零、格式退化成秒也看不出来。
    assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+08:00$/)
    assert.ok(
      record.ts.startsWith('2026-12-08T18:04:00.123'),
      '毫秒位必须被保留到微秒，实际：' + record.ts
    )
    assert.ok(report.ledgerPath.includes('2026-12-08'), '账本按 +08:00 的日期分目录')
    assert.ok(report.ledgerPath.endsWith(record.manifest_id + '.jsonl'), '文件名就是 manifest_id')
  } finally {
    temp.cleanup()
  }
})

test('用例 19：非 success 的账本记录必须带 error，否则拒绝构造', () => {
  const profile = makeProfile()
  assert.throws(
    () => buildManifestRecord({ profile, scene: 'timeliness-analysis', outcome: 'blocked' }),
    /必须给出 error/
  )
  const record = buildManifestRecord({
    profile,
    scene: 'timeliness-analysis',
    outcome: 'blocked',
    error: { code: 'authentication_failed', kind: 'environment', message: '缺凭据' },
    nowMs: Date.parse('2026-12-08T18:04:00+08:00'),
    random: () => 0.5
  })
  assert.equal(record.outcome, 'blocked')
  assert.equal(record.error.code, 'authentication_failed')
  assert.equal(record.manifest_id.startsWith('manifest_'), true)
})

test('用例 20：挂载后不再回源问上下文，解耦自检通过', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const stub = makeStubWithCounting()
    function makeStubWithCounting() {
      const built = makeProfileClient(profile, temp.cacheDir)
      const runtime = createClaudeRuntime({
        scene: 'timeliness-analysis',
        cepBaseUrl: 'http://127.0.0.1:8010',
        principal: 'sub:u-cep-runtime-claude@sf',
        scopes: ['context.read', 'tool.read'],
        profileClient: built.client,
        claudeHome: temp.dir,
        queryImpl: makeQueryStub([initMessage()], null).queryImpl,
        now: () => Date.parse('2026-12-08T18:04:00+08:00')
      })
      return { runtime, hits: built.hits }
    }
    const built = makeStubWithCounting()
    await built.runtime.mount()
    const requestsAtMount = built.runtime.profileClient.requestLog.length
    await built.runtime.runTurn({ prompt: '核验口径来源' })

    const checked = built.runtime.checkDecoupled()
    assert.equal(checked.decoupled, true)
    assert.equal(built.hits(), 1, '挂载期只应当发一次 Profile 请求')
    assert.equal(
      built.runtime.profileClient.requestLog.length,
      requestsAtMount,
      '跑完一轮后不应新增任何上下文请求'
    )
    const names = checked.checks.map((item) => item.name)
    assert.deepEqual(names, [
      'mounted',
      'spec_hash_present',
      'no_context_refetch_after_mount',
      'constraints_localized'
    ])
  } finally {
    temp.cleanup()
  }
})

test('用例 21：失败归类函数对纯运行错误不下环境结论', () => {
  const classified = classifyTurnFailure({
    messages: [],
    error: new TypeError('Cannot read properties of undefined')
  })
  assert.equal(classified.kind, 'runtime')
  assert.equal(classified.code, 'runtime_failure')
})

test('用例 22：429 与配额类信号同样归为环境不足', () => {
  for (const signal of ['rate_limit', '429 Too Many Requests', 'credit balance is too low']) {
    const classified = classifyTurnFailure({ messages: [], error: new Error(signal) })
    assert.equal(classified.kind, 'environment', signal + ' 应被判为环境不足')
  }
})

test('用例 23：默认拒绝清单覆盖了能碰到本机的宿主工具', () => {
  for (const name of ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Task']) {
    assert.ok(DEFAULT_DENIED_TOOLS.includes(name), '默认拒绝清单缺 ' + name)
  }
})

test('用例 24：外部中断被记为 interrupted（blocked），不冒充运行错误', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const controllerHolder = { signal: null }
    // 真实 SDK 被中断时的行为：先产出已到手的消息，再在收尾时抛一个中断错误。
    const stub = makeQueryStub(
      [initMessage()],
      Object.assign(new Error('aborted by external signal'), { name: 'AbortError' })
    )
    const built = makeRuntime(temp, profile, stub)
    await built.runtime.mount()

    // 中断源：在生成器跑到一半时触发，模拟上层取消。
    const external = new AbortController()
    controllerHolder.signal = external.signal
    const reporting = built.runtime.runTurn({
      prompt: '查一下转运时效',
      signal: external.signal,
      onMessage: () => {
        external.abort()
      }
    })
    const report = await reporting

    assert.equal(report.outcome, 'blocked')
    assert.equal(report.exitCode, 1, '中断是可控收尾，不能用环境不足的退出码 2')
    assert.equal(report.classification.code, 'interrupted')
    assert.equal(report.classification.kind, 'runtime')
    assert.ok(report.ledgerPath !== null, '中断也要留痕，否则无法复盘「为什么停了」')
  } finally {
    temp.cleanup()
  }
})
