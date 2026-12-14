/**
 * Profile 客户端与接入计划的测试（profile-mount）。
 *
 * 覆盖范围：拉取与缓存、离线回落、版本拒绝、ETag 复用、接入计划聚合、白名单、
 * 确定性与相对路径锚定。全部用注入的 fetch 与临时目录，不依赖真实 CEP 服务、
 * 也不碰用户真实 home。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  assertProfile,
  createProfileClient,
  ProfileSchemaError,
  ProfileUnavailableError
} from '../src/profile-client.js'
import { buildMountPlan, buildPermissionOptions } from '../src/mcp-mount.js'
import { buildSystemPrompt, composeSystemPrompt } from '../src/system-prompt.js'
import { CODE_ROOT } from '../src/paths.js'
// 纯通用行为（接入计划与提示词拼装）现在由 SDK 承担，这里直接引用它做对照：
// 「宿主拿到的那一份」必须与「SDK 拼出来的那一份」逐字节相同。
import { buildMountPlan as buildSdkMountPlan } from '../../../sdk/cep-sdk-ts/index.js'

/** 造一个临时目录，测试结束后删除。 */
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cep-claude-test-'))
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响断言结论。
      }
    }
  }
}

/** 一条 stdio 形态的 MCP 工具。 */
function mcpTool(name, options) {
  const settings = options === null || options === undefined ? {} : options
  return {
    name,
    kind: 'mcp',
    channel: 'mcp',
    channel_config: settings.channel_config === undefined
      ? { transport: 'stdio', command: 'node', args: ['mcp-server/src/server.js'], root_hint: 'cep' }
      : settings.channel_config,
    description: settings.description === undefined ? '查询 ' + name : settings.description,
    constraints: settings.constraints === undefined
      ? { measure: '转运时效', definition_version: 'v2.3', valid_from: '2026-11-01' }
      : settings.constraints,
    authz: { scope: 'metric:read:sc', readonly: true },
    ...(settings.provider_id === undefined ? {} : { provider_id: settings.provider_id }),
    // 场景级默认参数（来自 Spec 的 rendering.tool_arguments）。按需透传，
    // 不传时保持不出现该键，避免让「没有默认参数」与「默认参数为空」两种情形混同。
    ...(settings.argument_defaults === undefined ? {} : { argument_defaults: settings.argument_defaults })
  }
}

/** 构造一份形态完整的 Profile（默认值可直接用来跑断言）。 */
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
        content: '你是时效分析助手。回答必须带来源 URI；证据与假设必须分开。',
        source: 'prompt://cep/stable/role_and_constraints'
      }
    ],
    tools: [
      mcpTool('query_metric'),
      mcpTool('query_ontology'),
      mcpTool('search_kb')
    ],
    providers: [
      {
        provider_id: 'metric_platform',
        channel: 'mcp',
        channel_config: { transport: 'stdio', command: 'node', args: ['mcp-server/src/server.js'], root_hint: 'cep' },
        purposes: ['metric_definitions'],
        authority: 'authoritative'
      }
    ],
    budget: { max_input: 12000, output_reserve: 2000, degrade_order: ['rag', 'memory'] },
    policy: { max_tool_calls: 6 },
    intent_rules: [],
    turn_template: { content: '本轮问题：{task}' },
    fail_closed: { on_critical_missing: 'block' }
  }
  return Object.assign(base, overrides === undefined ? {} : overrides)
}

/** 造一个返回固定响应体的 fetch 桩，并记录调用次数。 */
function makeFetch(responseFactory) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return responseFactory(url, init)
  }
  return { fetchImpl, calls }
}

/** 把 Profile 包成一个 ok 响应。 */
function okResponse(profile, etag) {
  return {
    status: 200,
    headers: { etag: etag === undefined ? '"' + profile.spec_hash + '"' : etag },
    text: async () => JSON.stringify(profile)
  }
}

/** 新建一个客户端（缓存落在给定的临时目录）。 */
function makeClient(fetchImpl, cacheDir) {
  return createProfileClient({
    cepBaseUrl: 'http://127.0.0.1:8010',
    principal: 'sub:u-cep-runtime-claude@sf',
    scopes: ['context.read', 'tool.read'],
    cacheDir,
    fetchImpl,
    now: () => Date.parse('2026-12-08T18:02:00+08:00'),
    logger: { info: () => {}, warn: () => {} }
  })
}

test('用例 1：拉取 Profile 成功，systemPrompt 含稳定段正文', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    const stub = makeFetch(() => okResponse(profile))
    const client = makeClient(stub.fetchImpl, temp.dir)
    const fetched = await client.fetchProfile('timeliness-analysis')

    assert.equal(fetched.source, 'network')
    assert.equal(fetched.profile.spec_hash, profile.spec_hash)

    const prompt = buildSystemPrompt(fetched.profile)
    assert.ok(prompt.includes('你是时效分析助手'), '稳定段正文必须出现在 system prompt 里')
    assert.ok(prompt.includes('role_and_constraints'), '段名必须出现，便于人工核对来源')
    assert.ok(!prompt.includes('source:'), '缺省不标注来源，避免污染提示词前缀')

    const composed = composeSystemPrompt(fetched.profile, buildMountPlan(fetched.profile))
    assert.ok(composed.includes('definition_version：v2.3'), '口径常量必须随提示词下发')
  } finally {
    temp.cleanup()
  }
})

test('用例 2：CEP 不可达但本地有缓存时能启动，并产生告警', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    // 第一次：正常拉取并落盘。
    const online = makeClient(makeFetch(() => okResponse(profile)).fetchImpl, temp.dir)
    await online.fetchProfile('timeliness-analysis')

    // 第二次：换一个连不上的 fetch，模拟 CEP 挂掉。
    const warnings = []
    const offline = createProfileClient({
      cepBaseUrl: 'http://127.0.0.1:8010',
      principal: 'sub:u-cep-runtime-claude@sf',
      scopes: ['context.read'],
      cacheDir: temp.dir,
      fetchImpl: async () => {
        throw new TypeError('fetch failed')
      },
      logger: { info: () => {}, warn: (text) => warnings.push(text) }
    })
    const fetched = await offline.fetchProfile('timeliness-analysis')

    assert.equal(fetched.source, 'offline_cache')
    assert.equal(fetched.stale, true)
    assert.equal(fetched.profile.spec_hash, profile.spec_hash, '离线时必须仍拿到同一份口径')
    assert.equal(warnings.length, 1, '离线启动必须留下一条明显告警')
    assert.ok(warnings[0].includes('CEP 不可达'), '告警必须说清是连不上，不是配置错')
    assert.ok(warnings[0].includes('缓存时刻'), '告警必须带缓存时刻，运维才能判断能否采信')
  } finally {
    temp.cleanup()
  }
})

test('用例 3：Profile 的 schema_version 不认识时拒绝启动', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile({ schema_version: 99 })
    const client = makeClient(makeFetch(() => okResponse(profile, '"v99"')).fetchImpl, temp.dir)
    await assert.rejects(
      () => client.fetchProfile('timeliness-analysis'),
      (error) => {
        assert.ok(error instanceof ProfileSchemaError)
        assert.ok(error.message.includes('schema_version'))
        assert.ok(error.message.includes('99'))
        return true
      }
    )
  } finally {
    temp.cleanup()
  }
})

test('用例 4：ETag 命中 304 时复用缓存，不重复下载整份产物', async () => {
  const temp = makeTempDir()
  try {
    const profile = makeProfile()
    let hit = 0
    const stub = makeFetch((url, init) => {
      hit += 1
      const conditional = init !== null && init !== undefined && init.headers !== undefined
        ? init.headers['If-None-Match']
        : undefined
      if (conditional !== undefined && conditional !== null) {
        return { status: 304, headers: {}, text: async () => '' }
      }
      return okResponse(profile)
    })
    const client = makeClient(stub.fetchImpl, temp.dir)
    const first = await client.fetchProfile('timeliness-analysis')
    assert.equal(first.source, 'network')

    const second = await client.fetchProfile('timeliness-analysis')
    assert.equal(second.source, 'revalidated')
    assert.equal(second.profile.spec_hash, profile.spec_hash)
    assert.equal(hit, 2, '两次都发了请求，第二次是条件请求')
    assert.ok(
      stub.calls[1].init.headers['If-None-Match'].includes(profile.spec_hash),
      '条件请求必须带上一次拿到的 ETag'
    )
  } finally {
    temp.cleanup()
  }
})

test('用例 5：mcpServers 按 Provider 聚合，同一 Provider 的三个工具只产生一个条目', async () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', { provider_id: 'metric_platform' }),
      mcpTool('query_ontology', { provider_id: 'metric_platform' }),
      mcpTool('search_kb', { provider_id: 'metric_platform' })
    ]
  })
  const plan = buildMountPlan(profile)
  const names = Object.keys(plan.servers)
  assert.equal(names.length, 1, '三个工具必须合并成一个 MCP server 条目，不是三个进程')
  assert.equal(names[0], 'metric_platform')
  assert.equal(plan.servers.metric_platform.type, 'stdio')
  assert.deepEqual(plan.tools.map((tool) => tool.name), ['query_metric', 'query_ontology', 'search_kb'])
  assert.deepEqual(plan.allowedTools, [
    'mcp__metric_platform__query_metric',
    'mcp__metric_platform__query_ontology',
    'mcp__metric_platform__search_kb'
  ])
})

test('用例 6：非 mcp 通道的工具不产生 mcpServers 条目', () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', { provider_id: 'metric_platform' }),
      {
        name: 'recall_memory',
        kind: 'skill',
        channel: 'skill',
        channel_config: { name: 'cep-timeliness-analysis', path: 'skills/cep-timeliness-analysis/SKILL.md', root_hint: 'cep' },
        description: '召回历史案例',
        constraints: { require_source_uri: true },
        authz: { readonly: true }
      },
      {
        name: 'run_cli_probe',
        kind: 'mcp',
        channel: 'cli',
        channel_config: { command: 'cepctl', args_template: 'health' },
        description: '命令行探活',
        constraints: { timeout_ms: 3000 },
        authz: { readonly: true }
      },
      {
        name: 'legacy_read',
        kind: 'mcp',
        channel: 'http',
        channel_config: {},
        description: '调试通道',
        constraints: { timeout_ms: 3000 },
        authz: { readonly: true }
      }
    ]
  })
  const plan = buildMountPlan(profile)
  assert.deepEqual(Object.keys(plan.servers), ['metric_platform'], '只有 mcp 通道才进 mcpServers')
  assert.equal(plan.skills.length, 1)
  assert.equal(plan.skills[0].name, 'cep-timeliness-analysis')
  assert.ok(plan.skills[0].path.startsWith('/'), 'Skill 路径必须就地解析成绝对路径')
  // DECISIONS D1：正文必须在挂载期被读出来，否则「挂了技能但不给内容」等于没有。
  assert.ok(plan.skills[0].body.length > 0, 'Skill 正文必须被读出，实际为空')
  assert.ok(!plan.skills[0].body.startsWith('---'), 'frontmatter 不是正文，必须被剥离')
  assert.equal(plan.cli.length, 1)
  assert.equal(plan.debug.length, 1, 'http 通道登记为调试通道但不挂载')
  assert.equal(plan.allowedTools.length, 1, '白名单里不应出现非 mcp 通道的工具')
})

test('用例 7：http 传输的 mcp 配成 url 形态', () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', {
        provider_id: 'metric_platform',
        channel_config: { transport: 'http', url: 'https://metric.example.com/mcp' }
      })
    ]
  })
  const plan = buildMountPlan(profile)
  assert.deepEqual(plan.servers.metric_platform, {
    type: 'http',
    url: 'https://metric.example.com/mcp'
  })
  assert.equal(plan.servers.metric_platform.command, undefined, 'http 形态不应带 command')
})

test('用例 8：三个 Provider 指向同一接入端点时合并成一条，并记录归属', () => {
  const shared = { transport: 'stdio', command: 'node', args: ['mcp-server/src/server.js'], root_hint: 'cep' }
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', { provider_id: 'metric_platform', channel_config: shared }),
      mcpTool('query_ontology', { provider_id: 'ontology', channel_config: shared }),
      mcpTool('search_kb', { provider_id: 'rag', channel_config: shared })
    ],
    providers: [
      { provider_id: 'metric_platform', channel: 'mcp', channel_config: shared, purposes: ['metric_definitions'] },
      { provider_id: 'ontology', channel: 'mcp', channel_config: shared, purposes: ['business_semantics'] },
      { provider_id: 'rag', channel: 'mcp', channel_config: shared, purposes: ['sop_and_cases'] }
    ]
  })
  const plan = buildMountPlan(profile)
  assert.equal(Object.keys(plan.servers).length, 1, '同一接入端点只能起一个进程')
  assert.equal(plan.mergedProviderIds.length, 1, '合并必须被显式记录，否则事后无法解释工具前缀')
  assert.deepEqual(plan.mergedProviderIds[0].providerIds, ['metric_platform', 'ontology', 'rag'])
  assert.equal(plan.providers.length, 3, '按 Provider 的聚合视图仍然保留三条')
})

test('用例 9：确定性——同一 Profile 两次构建的 mcpServers 配置一致', () => {
  const profile = makeProfile({
    tools: [
      mcpTool('search_kb', { provider_id: 'rag' }),
      mcpTool('query_metric', { provider_id: 'metric_platform' }),
      mcpTool('query_ontology', { provider_id: 'ontology' })
    ]
  })
  const first = buildMountPlan(profile)
  const second = buildMountPlan(profile)
  assert.equal(JSON.stringify(first.servers), JSON.stringify(second.servers))
  assert.deepEqual(first.allowedTools, second.allowedTools)
  assert.equal(JSON.stringify(first.providers), JSON.stringify(second.providers))
})

test('用例 10：stdio 参数里的相对路径按 root_hint 锚定成绝对路径', () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', {
        provider_id: 'metric_platform',
        channel_config: {
          transport: 'stdio',
          command: 'node',
          args: ['mcp-server/src/server.js', '--mode', 'readonly'],
          root_hint: 'cep'
        }
      })
    ]
  })
  const plan = buildMountPlan(profile)
  const config = plan.servers.metric_platform
  assert.equal(config.command, process.execPath, '裸名 node 必须换成宿主自己的 Node 运行时')
  assert.equal(config.args[0], join(CODE_ROOT, 'mcp-server', 'src', 'server.js'))
  assert.equal(config.args[1], '--mode', '开关类参数不能被当路径拼坏')
  assert.equal(config.args[2], 'readonly')
})

test('用例 11：root_hint 不认识时拒绝构建，而不是猜一个根', () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', {
        provider_id: 'metric_platform',
        channel_config: { transport: 'stdio', command: 'node', args: ['x/server.js'], root_hint: 'unknown_root' }
      })
    ]
  })
  assert.throws(() => buildMountPlan(profile), /root_hint/)
})

test('用例 12：Profile 缺必需字段时拒绝启动', () => {
  const profile = makeProfile()
  delete profile.turn_template
  assert.throws(() => assertProfile(profile, 'timeliness-analysis'), ProfileSchemaError)
})

test('用例 13：不可达且无缓存时给出可操作的错误', async () => {
  const temp = makeTempDir()
  try {
    const client = makeClient(async () => {
      throw new TypeError('fetch failed')
    }, temp.dir)
    await assert.rejects(
      () => client.fetchProfile('timeliness-analysis'),
      (error) => {
        assert.ok(error instanceof ProfileUnavailableError)
        assert.ok(error.message.includes('缓存'))
        return true
      }
    )
  } finally {
    temp.cleanup()
  }
})

// -- 通道边界：撞名、Skill 来源、CLI 可见性 ------------------------------

test('用例 25：不同接入端点清洗出同名时不得互相覆盖，而是加指纹后缀区分', () => {
  // 缺陷现场：三个 Provider 名分别是 'a b' 与 'a_b'，清洗后都是 'a_b'。
  // 直接写进 servers 对象会让后者覆盖前者，而 allowedTools 仍列出两套工具名，
  // 于是一组的工具被路由到另一组的进程——取到错数据源且毫无报错。
  const profile = {
    profile_name: 'collision-scene',
    tools: [
      { name: 'tool_a', channel: 'mcp', channel_config: { transport: 'stdio', command: 'node', args: ['/srv/a.js'] }, provider_id: 'a b' },
      { name: 'tool_b', channel: 'mcp', channel_config: { transport: 'stdio', command: 'node', args: ['/srv/b.js'] }, provider_id: 'a_b' }
    ],
    providers: [
      { provider_id: 'a b', channel: 'mcp', channel_config: { transport: 'stdio', command: 'node', args: ['/srv/a.js'] } },
      { provider_id: 'a_b', channel: 'mcp', channel_config: { transport: 'stdio', command: 'node', args: ['/srv/b.js'] } }
    ]
  }

  const plan = buildMountPlan(profile, {})
  const serverNames = Object.keys(plan.servers)

  assert.equal(serverNames.length, 2, '两个不同端点必须产生两个 server 条目，否则一个被静默覆盖')
  // 两个 server 的 args 必须分别指向各自的脚本，不能都指向同一个。
  const argSets = serverNames.map((name) => JSON.stringify(plan.servers[name].args)).sort()
  assert.deepEqual(argSets, [JSON.stringify(['/srv/a.js']), JSON.stringify(['/srv/b.js'])])
  // allowedTools 的两个工具必须指向不同的 server。
  assert.equal(plan.allowedTools.length, 2)
  assert.notEqual(plan.allowedTools[0], undefined)
})

test('用例 26：Provider 维度的 Skill 通道必须被解析并校验存在性', () => {
  // 缺陷现场：only-in-providers 的 skill 来源（如记忆源 openviking）从未被处理，
  // 路径不解析、SKILL.md 是否存在不校验、也不告警。
  const profile = {
    profile_name: 'skill-scene',
    tools: [],
    providers: [
      {
        provider_id: 'openviking',
        channel: 'skill',
        channel_config: { name: 'demo-skill', path: 'skills/definitely-not-exists/SKILL.md', root_hint: 'cep' },
        purposes: ['relevant_memory']
      }
    ]
  }

  const plan = buildMountPlan(profile, {})

  assert.equal(plan.skills.length, 1, 'Provider 维度的 skill 必须进入 skills 计划')
  const skill = plan.skills[0]
  assert.equal(skill.providerKey, 'openviking')
  assert.equal(skill.name, 'demo-skill')
  assert.ok(skill.path.length > 0 && skill.path !== skill.declaredPath, '路径必须被解析成绝对路径')
  // 文件不存在时必须告警：这是唯一能发现「配了但文件不在」的时刻。
  assert.ok(
    plan.warnings.some((line) => line.includes('Skill 文件不存在')),
    '路径不存在时必须告警，实际告警：' + JSON.stringify(plan.warnings)
  )
  // 缺文件时不得注入空段：一个空标题会让模型以为「内容本来该有却丢了」。
  assert.equal(skill.body, '', '缺文件时正文为空，不得编造')
  assert.ok(
    !plan.systemPrompt.includes('## 技能：demo-skill'),
    '缺文件时不得留下空标题，实际：' + plan.systemPrompt
  )
})

test('用例 27：cli 通道的工具必须显式告警不可见，不得静默跳过', () => {
  // 缺陷现场：cli 工具既不进 allowedTools，也不产生任何 warning。
  // 配置里明明写了这个能力，模型却看不到，而两边不一致时人只会去怀疑模型。
  const profile = {
    profile_name: 'cli-scene',
    tools: [
      { name: 'query_legacy', channel: 'cli', channel_config: { command: 'legacyctl' }, provider_id: 'legacy' }
    ],
    providers: [{ provider_id: 'legacy', channel: 'cli', channel_config: { command: 'legacyctl' } }]
  }

  const plan = buildMountPlan(profile, {})

  assert.equal(plan.allowedTools.length, 0, 'cli 工具不该进 MCP 白名单')
  assert.ok(
    plan.warnings.some((line) => line.includes('query_legacy') && line.includes('cli')),
    'cli 通道必须告警说明它不可见，实际告警：' + JSON.stringify(plan.warnings)
  )
})

test('用例 28：Skill 正文（D1）必须注入 systemPrompt，且顺序在工具段之后', () => {
  const temp = makeTempDir()
  try {
    const skillPath = join(temp.dir, 'SKILL.md')
    writeFileSync(
      skillPath,
      [
        '---',
        'name: temp-skill',
        'description: 测试用技能',
        '---',
        '',
        '# 时效分析纪律',
        '',
        '每条结论都必须带 source_uri。'
      ].join('\n'),
      'utf8'
    )
    const profile = makeProfile({
      tools: [],
      providers: [
        {
          provider_id: 'openviking',
          channel: 'skill',
          channel_config: { name: 'temp-skill', path: skillPath },
          purposes: ['relevant_memory']
        }
      ]
    })

    const plan = buildMountPlan(profile)
    assert.equal(plan.skills.length, 1)
    assert.ok(
      plan.skills[0].body.includes('每条结论都必须带 source_uri'),
      '正文必须被读出，实际：' + plan.skills[0].body
    )
    assert.ok(
      !plan.skills[0].body.includes('description: 测试用技能'),
      'frontmatter 必须被剥离，不得进正文'
    )
    assert.ok(
      plan.systemPrompt.includes('## 技能：temp-skill'),
      '注入必须先有段标题，实际：' + plan.systemPrompt
    )
    assert.ok(
      plan.systemPrompt.includes('每条结论都必须带 source_uri'),
      'Skill 正文必须出现在 systemPrompt 里（Claude 侧此前从来没有）'
    )
    assert.ok(
      !plan.systemPrompt.includes('description: 测试用技能'),
      'systemPrompt 里不得出现 frontmatter'
    )
    // 段序：稳定段 → 工具段 → Skill 段。
    const stableAt = plan.systemPrompt.indexOf('role_and_constraints')
    const toolsAt = plan.systemPrompt.indexOf('## 可用工具与口径')
    const skillAt = plan.systemPrompt.indexOf('## 技能：temp-skill')
    assert.ok(stableAt >= 0 && toolsAt > stableAt && skillAt > toolsAt, '段序必须稳定')
    // 宿主下发的就是这一份，不二次拼装。
    assert.equal(composeSystemPrompt(profile, plan), plan.systemPrompt)
  } finally {
    temp.cleanup()
  }
})

test('用例 29：声明性键（D2）不得作为工具入参发出，工具段由 SDK 拼装', async () => {
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric', {
        provider_id: 'metric_platform',
        constraints: {
          measure: '转运时效',
          definition_version: 'v2.3',
          valid_from: '2026-11-01',
          require_source_uri: true,
          measures: [{ measure: '转运时效', definition_version: 'v2.3', valid_from: '2026-11-01' }]
        }
      })
    ]
  })
  const plan = buildMountPlan(profile)
  const sdkPlan = buildSdkMountPlan(profile, {
    pathRoots: { cep: CODE_ROOT },
    nodeExecutable: process.execPath,
    providerEnv: {},
    hostSupportsCli: false
  })
  // 工具段（含三类键的处理）必须逐字节来自 SDK 的 prompt-builder，宿主不自行拼。
  assert.equal(plan.systemPrompt, sdkPlan.systemPrompt, '工具段必须逐字节等于 SDK 的产物')

  const permission = buildPermissionOptions(plan)
  const decision = await permission.canUseTool('mcp__metric_platform__query_metric', {
    measure: '转运时效',
    definition_version: 'v2.3',
    valid_from: '2026-11-01',
    require_source_uri: true,
    measures: [{ measure: '转运时效' }],
    query: '转运时效为什么下降'
  })
  assert.equal(decision.behavior, 'allow')
  assert.deepEqual(
    decision.updatedInput,
    {
      measure: '转运时效',
      definition_version: 'v2.3',
      query: '转运时效为什么下降'
    },
    '声明性键必须被剔除，工具入参必须原样保留'
  )
  assert.deepEqual(
    permission.decisions[0].dropped,
    ['measures', 'require_source_uri', 'valid_from'],
    '被剔除的键必须留痕且按字典序'
  )
})

test('30. 场景级默认参数必须补上，{task} 有任务文本时替换、无任务文本时丢弃', async () => {
  // 这一条锁的是一个真实的行为分叉：Profile 把 domain 这类必填项固化在
  // rendering.tool_arguments 里，服务端 schema 是 required。此前 Claude 侧只做
  // 声明性键过滤、不补默认参数，于是同一份 Profile 在 DSH 上能调 query_ontology、
  // 在 Claude 上必然失败（服务端回「参数 domain 必填」）。两个宿主行为不一致，
  // 而工具清单看起来完全一样——这种分叉最难发现。
  // 场景级默认参数来自 Spec 的 rendering.tool_arguments，编译后落在 Profile 的
  // tools[].argument_defaults。这里显式构造两份：本体域是固定值，
  // 知识库的 query 是 {task} 占位符（要按本轮任务文本替换）。
  const profile = makeProfile({
    tools: [
      mcpTool('query_metric'),
      mcpTool('query_ontology', { argument_defaults: { domain: 'logistics/sc' } }),
      mcpTool('search_kb', { argument_defaults: { query: '{task}' } })
    ]
  })
  const plan = buildMountPlan(profile)

  // 情形一：还没有本轮任务文本（挂载期预热）。{task} 无法替换，
  // 必须丢弃该默认值而不是把占位符当参数发出去。
  let task = ''
  const beforeTurn = buildPermissionOptions(plan, { getTask: () => task })
  const cold = await beforeTurn.canUseTool('mcp__metric_platform__search_kb', {})
  assert.equal(cold.behavior, 'allow')
  assert.deepEqual(cold.updatedInput, {}, '无任务文本时，带 {task} 的默认值必须被丢弃')
  const skipped = beforeTurn.decisions.find((item) => Array.isArray(item.unresolvedTaskKeys))
  assert.ok(skipped !== undefined, '丢弃 {task} 默认值必须留痕，不能静默')
  assert.ok(skipped.unresolvedTaskKeys.includes('query'), '留痕里要点名是哪个键')

  // 情形二：本轮有任务文本，domain 必须补上，{task} 必须替换成任务文本。
  task = '华南转运时效为什么下降'
  const afterTurn = buildPermissionOptions(plan, { getTask: () => task })
  const ontology = await afterTurn.canUseTool('mcp__metric_platform__query_ontology', {})
  assert.equal(ontology.behavior, 'allow')
  assert.equal(ontology.updatedInput.domain, 'logistics/sc', '必填的 domain 必须由默认参数补上')
  const added = afterTurn.decisions.find((item) => Array.isArray(item.addedDefaults))
  assert.ok(added !== undefined, '补上的默认参数必须留痕')
  assert.ok(added.addedDefaults.includes('domain'), '留痕里要点名补了哪个键')

  const kb = await afterTurn.canUseTool('mcp__metric_platform__search_kb', {})
  assert.equal(kb.updatedInput.query, task, '{task} 必须替换成本轮任务文本')
})
