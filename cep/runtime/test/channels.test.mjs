/**
 * 按通道接入 Provider 的验收测试。
 *
 * 【要锁住的东西】
 *   需求一：Provider 的访问能力由 Profile 下发「怎么接」（MCP 启动描述 / CLI 命令 /
 *           Skill 正文），由运行时用宿主原生能力接入，不再一律经 CEP 的 HTTP 端点
 *           代取。因此本文件的主线断言是「真的 spawn 了进程、真的讲了协议、真的
 *           拼了命令行」，而不是「HTTP 桩收到了什么」。
 *   需求二：Skill 通道只提供行为指引，不提供取数；这条边界一旦模糊，方法论正文
 *           会被当成业务证据引用，出处就断了。
 *
 * 【为什么用替身而不是真 mcp-server】
 * 真 mcp-server 会转手去调 CEP，单元测试就变成了集成测试，且必须有一个活着的
 * 服务才能绿。这里用两个零依赖替身（fake-mcp-server 与 echo-cli），让协议、
 * 复用、崩溃恢复、参数拼接、错误包装都能在无网络下确定性断言。
 * 真实联调另有一组证据，两者互补而不是互相替代。
 *
 * 覆盖（对应交付约定的 10 条）：
 *   1. Profile 里 channel=mcp 的工具，执行时真的 spawn 并完成 initialize；
 *   2. tools/list 能列到工具名，名字对不上时给出可用清单；
 *   3. tools/call 的结果被正确转成内部结构（fragments/filteredOut/warnings）；
 *   4. 同一 Provider 连续两次调用只 spawn 一次；
 *   5. 子进程崩溃后能被重新拉起；
 *   6. cli 通道按 args_template 拼对参数；
 *   7. cli 非零退出码被包装成业务错误且消息含原文；
 *   8. skill 通道正文注入稳定段，且不产生可调用工具；
 *   9. channel=http 时仍走旧路径（回归）；
 *  10. 未知 channel 报清晰错误而不是静默跳过。
 * 另有：stdout 混入非 JSON 不崩、Skill 被调用时明确报错、cli 输出非 JSON 带原文、
 * mcp 缺必填参数报错。
 *
 * 本轮补充（19 至 23）：cli 通道的执行期与配置期边界。这些用例补的是覆盖空洞，
 * 不是新增能力——fixture 早就提供了 --slow 分支，却一直没有用例驱动它：
 *  19. 超时必须 SIGKILL 掐死子进程并当场返回（不许等子进程自己退，也不许返回空结果）；
 *  20. 字符串形态的 args_template 先切分后替换，值里的空格不被切碎；
 *  21. 占位符取值的序列化口径（数组逗号连接、对象 JSON、标量转字符串）；
 *  22. 未知占位符直接报错，不静默替换成空串；
 *  23. 接入描述的最小合法集：缺 command 或形态非法都在挂载前报错，裸命令名不被拼成路径。
 *
 * 运行：node --test test/channels.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

import { apply } from '../src/index.js'
import {
  CliConfigError,
  CliExecutionError,
  CliOutputError,
  create as createCliChannel,
  expandArgsTemplate,
  expandTemplate,
  resolveRoot as resolveCliRoot
} from '../src/channels/cli.js'
import {
  McpConfigError,
  McpToolError,
  McpTransportError,
  activeConnectionCount,
  parseEvidenceText,
  selectArguments,
  shutdownAll
} from '../src/channels/mcp.js'
import { SkillNotInvocableError, stripFrontmatter } from '../src/channels/skill.js'
import { ChannelConfigError, createProviderClient, resolveChannelName } from '../src/provider-client.js'

/** 测试替身路径：相对仓库根的路径，用来证明运行时按自身位置锚定而不写死绝对路径。 */
const FAKE_MCP = 'runtime/test/fixtures/fake-mcp-server.mjs'
const ECHO_CLI = 'runtime/test/fixtures/echo-cli.mjs'
const FAKE_SKILL = 'runtime/test/fixtures/skill/SKILL.md'

/** 桩服务状态。 */
const stub = { server: null, baseUrl: null, requests: [], profile: null }

/** 临时 home：Profile 缓存与本地账本落在这里，用例之间互不影响。 */
let tempHome = null

/** 每用例一个状态目录，用来记录 spawn 次数。 */
let stateDir = null

/**
 * 造一份通道齐全的 Profile。
 *
 * tools 全部走 mcp，providers 里额外挂一个 skill 通道的 Provider：
 * 这正是真实产物 /v1/profiles/timeliness-analysis 的形状（三个工具 + openviking）。
 *
 * @param {object} [overrides] 覆盖字段。
 * @returns {object} Profile。
 */
function profileFor(overrides) {
  const mcpConfig = {
    transport: 'stdio',
    command: 'node',
    args: [FAKE_MCP],
    root_hint: 'cep',
    env: { FAKE_MCP_STATE_DIR: stateDir }
  }
  const base = {
    schema_version: 1,
    profile_name: 'timeliness-analysis',
    spec_version: '1.0.0',
    spec_hash: 'sha256:deadbeef',
    compiled_at: '2026-12-08T14:00:00+08:00',
    ttl_seconds: 300,
    stable_sections: [
      { section: 'role_and_constraints', content: '你是时效分析助手，回答必须带来源 URI。' }
    ],
    tools: [
      {
        name: 'query_metric',
        kind: 'mcp',
        channel: 'mcp',
        channel_config: mcpConfig,
        description: '查询指标口径',
        constraints: {
          require_source_uri: true,
          measures: [{ measure: '转运时效', definition_version: 'v2.3' }],
          measure: '转运时效',
          definition_version: 'v2.3'
        },
        authz: { scope: 'metric:read:sc', readonly: true }
      },
      {
        name: 'search_kb',
        kind: 'mcp',
        channel: 'mcp',
        channel_config: mcpConfig,
        description: '检索知识库',
        constraints: { max_results: 5, query: '转运时效 SOP' },
        authz: { scope: 'rag:read:kb', readonly: true }
      }
    ],
    providers: [
      {
        provider_id: 'metric_platform',
        channel: 'mcp',
        channel_config: mcpConfig,
        purposes: ['metric_definitions']
      },
      {
        provider_id: 'openviking',
        channel: 'skill',
        channel_config: { name: 'fixture-skill', path: FAKE_SKILL, root_hint: 'cep' },
        purposes: ['relevant_memory']
      }
    ],
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: ['optional_memory'] },
    policy: { authorization: 'required' },
    intent_rules: [],
    turn_template: { section: 'task_context', content: '按口径作答。' },
    fail_closed: { on_critical_missing: true, on_measure_conflict: 'fail_closed' }
  }
  return { ...base, ...(overrides === undefined ? {} : overrides) }
}

/**
 * 起桩服务：Profile、凭证、Provider 直读、账本批量四个端点。
 * @returns {Promise<void>} 监听完成。
 */
async function startStub() {
  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      stub.requests.push({ method: req.method, url: req.url, headers: req.headers, body })

      if (req.method === 'GET' && req.url !== undefined && req.url.startsWith('/v1/profiles/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(stub.profile === null ? profileFor() : stub.profile))
        return
      }

      if (req.url === '/v1/capability-tokens') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            token: 'tok-http-regression',
            expires_at: new Date(Date.now() + 900 * 1000).toISOString().replace('.000Z', '+00:00'),
            scopes: JSON.parse(body).scopes,
            scene: JSON.parse(body).scene
          })
        )
        return
      }

      if (req.url !== undefined && req.url.startsWith('/v1/providers/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            provider_id: req.url.split('/')[3],
            purpose: JSON.parse(body).purpose,
            fragments: [{ fragment_id: 'f1', source_uri: 'metric://http-path', content: 'HTTP 通道片段' }],
            filtered_out: 0,
            latency_ms: 4,
            warnings: []
          })
        )
        return
      }

      if (req.url === '/v1/manifests/batch') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ appended: 0, skipped: 0, appended_ids: [], skipped_ids: [] }))
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no route' } }))
    })
  })
  await new Promise((resolve) => stub.server.listen(0, '127.0.0.1', resolve))
  stub.baseUrl = 'http://127.0.0.1:' + String(stub.server.address().port)
}

/**
 * 造一个只够跑通挂载与工具注册的 ctx 桩。
 * @returns {object} ctx 与记录容器。
 */
function createCtxStub() {
  const sections = []
  const registrations = new Map()
  const warns = []
  const ctx = {
    systemPrompt: {
      section(section) {
        assert.ok(Number.isFinite(section.order), 'section.order 必须是有限数')
        sections.push({ ...section })
      }
    },
    tools: {
      register(definition) {
        assert.equal(typeof definition.execute, 'function', '注册的工具必须有 execute')
        registrations.set(definition.name, definition)
      },
      restrict() {}
    },
    on() {},
    effect() {},
    // 插件日志门面按 DSH 的调用形态传参：warn('%s', text)。桩要按同样形态收，
    // 否则收到的永远是格式串 %s，断言会误判成「没有告警」。
    logger: {
      info: () => {},
      warn: (format, ...rest) => warns.push(rest.length === 0 ? String(format) : rest.join(' '))
    }
  }
  return { ctx, sections, registrations, warns }
}

/**
 * 造一份插件配置。
 * @param {object} [overrides] 覆盖字段。
 * @returns {object} 配置。
 */
function configFor(overrides) {
  return {
    cepBaseUrl: stub.baseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
    sceneHint: 'timeliness-analysis',
    failOpen: true,
    cepHome: tempHome,
    manifestAutoFlush: false,
    ...(overrides === undefined ? {} : overrides)
  }
}

/**
 * 造一个走指定通道的 provider 客户端。
 * @param {object} [extra] 覆盖参数。
 * @returns {object} provider 与日志容器。
 */
function providerFor(extra) {
  const options = extra === undefined ? {} : extra
  const warns = []
  const provider = createProviderClient({
    transport: {
      request: async () => {
        throw new Error('本用例不应走 HTTP 通道')
      }
    },
    capability: options.capability === undefined ? null : options.capability,
    providerByTool: {},
    channelTimeoutMs: options.channelTimeoutMs === undefined ? 5000 : options.channelTimeoutMs,
    logger: { info: () => {}, warn: (text) => warns.push(String(text)) }
  })
  return { provider, warns }
}

/**
 * 读 spawn 日志的行数（没起过进程时为 0）。
 * @returns {number} spawn 次数。
 */
function spawnCount() {
  try {
    const text = readFileSync(join(stateDir, 'spawn.log'), 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').length
  } catch {
    return 0
  }
}

/** 造一个 mcp 通道的接入描述（每个用例用独立 stateDir，避免复用串味）。 */
function mcpConfig() {
  return {
    transport: 'stdio',
    command: 'node',
    args: [FAKE_MCP],
    root_hint: 'cep',
    env: { FAKE_MCP_STATE_DIR: stateDir }
  }
}

before(async () => {
  await startStub()
})

after(async () => {
  await shutdownAll()
  if (stub.server !== null) {
    await new Promise((resolve) => stub.server.close(resolve))
    stub.server = null
  }
  if (tempHome !== null) {
    rmSync(tempHome, { recursive: true, force: true })
    tempHome = null
  }
})

beforeEach(async () => {
  // 每个用例前清空连接注册表并换状态目录：spawn 计数与连接复用断言才能隔离。
  await shutdownAll()
  if (tempHome !== null) rmSync(tempHome, { recursive: true, force: true })
  if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true })
  tempHome = mkdtempSync(join(tmpdir(), 'cep-channels-home-'))
  stateDir = mkdtempSync(join(tmpdir(), 'cep-channels-state-'))
  stub.requests.length = 0
})

test('1. Profile 里 channel=mcp 的工具，执行时真的 spawn 进程并完成 initialize 握手', async () => {
  stub.profile = profileFor()
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  assert.ok(stubObject.registrations.has('query_metric'), 'mcp 通道的工具必须注册成功')
  const definition = stubObject.registrations.get('query_metric')
  const result = await definition.execute({}, { agent: undefined })

  assert.equal(spawnCount(), 1, '必须真的拉起一个 MCP 子进程')
  assert.ok(String(result.text).includes('metric://sf/timeliness/transfer@v2.3'), '结果必须带出片段来源')

  // 握手成功的证据：initialize 之后才可能拿到 tools/list 的工具名，
  // 而工具名对不上会在通道层直接抛错，因此能取到片段就说明握手确实完成了。
  stub.profile = null
})

test('2. MCP 通道能 tools/list 并匹配工具名；名字对不上时给出可用清单', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_dimension',
        purpose: 'metric_definitions',
        channel: 'mcp',
        channelConfig: mcpConfig(),
        constraints: { measure: '转运时效' }
      }),
    (error) => {
      assert.ok(error instanceof McpToolError)
      assert.ok(error.message.includes('query_metric'), '必须回显可用工具名')
      assert.ok(error.message.includes('search_kb'), '必须回显可用工具名')
      return true
    }
  )

  const ok = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: mcpConfig(),
    constraints: { measure: '转运时效', definition_version: 'v2.3' }
  })
  assert.equal(ok.channel, 'mcp')
  assert.equal(ok.fragments.length, 2)
})

test('3. tools/call 的文本结果被正确转成内部结构（来源、版本、过滤数、告警）', async () => {
  const { provider } = providerFor()
  const result = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: mcpConfig(),
    constraints: {
      // 这份 constraints 同时带了给 CEP 看的字段与工具入参：通道必须按
      // inputSchema 过滤，否则真服务端的 additionalProperties=false 会判非法。
      require_source_uri: true,
      measures: [{ measure: '转运时效', definition_version: 'v2.3' }],
      measure: '转运时效',
      definition_version: 'v2.3'
    }
  })

  assert.equal(result.fragments.length, 2)
  const first = result.fragments[0]
  assert.equal(first.source_uri, 'metric://sf/timeliness/transfer@v2.3', '来源必须解回结构，不能只剩散文')
  assert.equal(first.version, 'v2.3')
  assert.equal(first.valid_from, '2026-11-01')
  assert.ok(String(first.content).includes('转运时效口径 v2.3'))
  assert.ok(String(first.content).includes('"definition_version":"v2.3"'), '合法入参必须原样下发给服务端')
  assert.ok(
    !String(first.content).includes('require_source_uri'),
    '给 CEP 看的约束不得塞进 MCP 入参'
  )
  assert.equal(result.filteredOut, 2, '过滤条数必须解出来，否则「真没有」与「你看不到」分不清')
  assert.deepEqual(result.warnings, ['样例告警一', '样例告警二'])
  assert.ok(result.latencyMs >= 0, '必须记录实测耗时')
  assert.deepEqual(result.diagnostics.droppedArguments.sort(), ['measures', 'require_source_uri'].sort())
})

test('4. 同一 Provider 连续两次调用只 spawn 一次（连接复用）', async () => {
  const { provider } = providerFor()
  const read = () =>
    provider.read({
      toolName: 'query_metric',
      purpose: 'metric_definitions',
      channel: 'mcp',
      channelConfig: mcpConfig(),
      constraints: { measure: '转运时效' }
    })

  await read()
  await read()
  await read()

  assert.equal(spawnCount(), 1, '三次调用必须复用同一个子进程')
  assert.equal(activeConnectionCount(), 1, '注册表里只应有一条连接')

  // 不同 Provider 共用同一份服务端描述时也不该重复起进程：Profile 常把三个
  // 工具全部指向同一个 mcp-server，按实例缓存会起三个。
  const second = providerFor()
  await second.provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    providerId: 'metric_platform_shadow',
    channel: 'mcp',
    channelConfig: mcpConfig(),
    constraints: { measure: '转运时效' }
  })
  assert.equal(spawnCount(), 1, '同一服务端描述的第二个 Provider 也应共用连接')
})

test('5. 子进程崩溃后能被重新拉起，不让一次失败永久失效', async () => {
  const { provider } = providerFor()
  const config = {
    ...mcpConfig(),
    env: { FAKE_MCP_STATE_DIR: stateDir, FAKE_MCP_CRASH_ONCE: '1' }
  }

  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'mcp',
        channelConfig: config,
        constraints: { measure: '转运时效' }
      }),
    (error) => {
      assert.ok(error instanceof McpTransportError, '崩溃必须如实表现为传输错误')
      assert.ok(error.message.includes('退出'), '错误信息要说明子进程退出了')
      return true
    }
  )
  assert.equal(spawnCount(), 1)

  // 第二次调用：连接已失效，通道必须重新拉起并重新握手，而不是永久不可用。
  const recovered = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: config,
    constraints: { measure: '转运时效' }
  })
  assert.equal(recovered.fragments.length, 2, '重新拉起后必须能正常取到片段')
  assert.equal(spawnCount(), 2, '必须重新 spawn 一次')
})

test('6. cli 通道按 args_template 拼对参数（回显脚本断言）', async () => {
  const { provider } = providerFor()
  const result = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'cli',
    channelConfig: {
      command: 'node',
      root_hint: 'cep',
      args_template: [ECHO_CLI, '--measure', '{measure}', '--version', '{definition_version}', '--tool', '{tool}']
    },
    constraints: { measure: '转运时效', definition_version: 'v2.3', require_source_uri: true }
  })

  assert.equal(result.channel, 'cli')
  assert.equal(result.fragments.length, 1)
  assert.equal(result.fragments[0].source_uri, 'cli://echo')

  // 回显脚本把真实收到的 argv 写进了片段正文，因此这里断言的就是被执行进程看到
  // 的参数：占位符逐个替换、未被工具语法接受的约束不会变成位置参数。
  const echoed = JSON.parse(String(result.fragments[0].content).replace('回显参数：', ''))
  assert.deepEqual(
    echoed,
    ['--measure', '转运时效', '--version', 'v2.3', '--tool', 'query_metric'],
    '参数必须按模板逐项拼对'
  )
  assert.equal(result.diagnostics.exitCode, 0)
})

test('7. cli 非零退出码被包装成业务错误，且消息含原始输出', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'cli',
        channelConfig: {
          command: 'node',
          root_hint: 'cep',
          args_template: [ECHO_CLI, '--fail']
        },
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof CliExecutionError, '非零退出必须是业务错误而不是空结果')
      assert.ok(error.message.includes('boom'), '必须带 stderr 原文，便于当场定位')
      assert.ok(error.message.includes('部分输出'), '必须带 stdout 原文')
      assert.equal(error.details.exitCode, 2, '退出码要进诊断')
      return true
    }
  )
})

test('8. skill 通道正文注入稳定段（剥掉 frontmatter），且不产生可调用工具', async () => {
  stub.profile = profileFor()
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  const skillSection = stubObject.sections.find((item) => item.name === 'context:skill:openviking')
  assert.notEqual(skillSection, undefined, 'skill 正文必须注入稳定段')
  assert.equal(skillSection.order, 1001, 'skill 段应紧随稳定段之后')
  assert.ok(skillSection.text.includes('# 测试技能：口径取数纪律'), '正文必须来自 SKILL.md')
  assert.ok(!skillSection.text.includes('name: fixture-skill'), 'frontmatter 不能进稳定段')
  assert.ok(!skillSection.text.startsWith('---'), 'frontmatter 分隔符不能留在正文里')

  // 工具集里只有 mcp 通道的两个工具；skill Provider 没有对应的可调工具。
  assert.deepEqual([...stubObject.registrations.keys()].sort(), ['query_metric', 'search_kb'])
  stub.profile = null
})

test('9. channel=http（或未声明）时仍走旧路径：providers/{id}/read 且带 Bearer（回归）', async () => {
  const legacyTools = profileFor().tools.map((tool) => {
    const copy = { ...tool }
    delete copy.channel
    delete copy.channel_config
    return copy
  })
  stub.profile = profileFor({ tools: legacyTools, providers: [] })
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  const definition = stubObject.registrations.get('query_metric')
  const result = await definition.execute({}, { agent: undefined })

  const readRequests = stub.requests.filter((item) => item.url.startsWith('/v1/providers/'))
  assert.equal(readRequests.length, 1, '未声明通道必须回到旧的直读端点')
  assert.equal(readRequests[0].url, '/v1/providers/metric_platform/read')
  assert.equal(readRequests[0].headers.authorization, 'Bearer tok-http-regression', '旧路径必须带 CEP 凭证')
  assert.ok(String(result.text).includes('HTTP 通道片段'))
  assert.equal(spawnCount(), 0, '旧路径不得拉起任何 MCP 子进程')
  stub.profile = null
})

test('10. 未知 channel 报清晰错误，而不是静默跳过或退回 http', async () => {
  assert.throws(
    () => resolveChannelName({ channel: 'grpc' }),
    (error) => {
      assert.ok(error instanceof ChannelConfigError)
      assert.ok(error.message.includes('grpc'))
      assert.ok(error.message.includes('http、mcp、cli、skill'), '必须列出支持的通道')
      return true
    }
  )

  // 挂载期也不能因为一个工具通道写错就整体起不来：跳过它并告警，其余工具照常。
  const brokenTools = profileFor().tools.map((tool) =>
    tool.name === 'query_metric' ? { ...tool, channel: 'grpc' } : tool
  )
  stub.profile = profileFor({ tools: brokenTools })
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  assert.ok(!stubObject.registrations.has('query_metric'), '通道认不出的工具必须跳过')
  assert.ok(stubObject.registrations.has('search_kb'), '其余工具不受影响')
  assert.ok(
    stubObject.warns.some((text) => text.includes('不认识的取数通道')),
    '必须留告警，否则模型会以为这个能力不存在'
  )
  assert.equal(spawnCount(), 0)
  stub.profile = null
})

test('11. MCP 的 stdout 混入非协议行时不崩，只记诊断并继续取数', async () => {
  const { provider } = providerFor()
  const config = {
    ...mcpConfig(),
    env: { FAKE_MCP_STATE_DIR: stateDir, FAKE_MCP_NOISE: '1' }
  }
  const result = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: config,
    constraints: { measure: '转运时效' }
  })

  assert.equal(result.fragments.length, 2, '一行噪声不得让整条连接失效')
  assert.ok(
    result.diagnostics.badLines.some((line) => line.includes('不该出现在 stdout')),
    '非 JSON 行必须落进诊断'
  )
})

test('12. Skill 通道被当成取数通道调用时，明确说明「只提供行为指引」', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_memory',
        purpose: 'relevant_memory',
        channel: 'skill',
        channelConfig: { name: 'fixture-skill', path: FAKE_SKILL, root_hint: 'cep' },
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof SkillNotInvocableError)
      assert.ok(error.message.includes('只提供行为指引，不提供取数'), '必须把边界说清楚')
      return true
    }
  )
})

test('13. cli 的 stdout 不是 JSON 时，错误信息带原文', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'cli',
        channelConfig: {
          command: 'node',
          root_hint: 'cep',
          args_template: [ECHO_CLI, '--garbage']
        },
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof CliOutputError)
      assert.ok(error.message.includes('这不是 JSON'), '必须带 stdout 原文，否则无从定位')
      return true
    }
  )
})

test('14. mcp 工具缺必填参数时报错，不替模型猜一个值', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'mcp',
        channelConfig: mcpConfig(),
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof McpToolError)
      assert.ok(error.message.includes('measure'), '必须点名缺了哪个必填参数')
      assert.ok(error.message.includes('default_arguments'), '必须给出补齐的方向')
      return true
    }
  )
})

test('15. 通道边界：未知 root_hint 与缺 channel_config 都给出可执行错误', async () => {
  const { provider } = providerFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'mcp',
        channelConfig: { transport: 'stdio', command: 'node', args: [FAKE_MCP], root_hint: 'moon' },
        constraints: { measure: '转运时效' }
      }),
    (error) => {
      assert.ok(error instanceof McpConfigError)
      assert.ok(error.message.includes('root_hint'))
      return true
    }
  )

  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'mcp',
        channelConfig: {},
        constraints: { measure: '转运时效' }
      }),
    (error) => {
      // 空的接入描述在 provider-client 这一层就被拦下：它已经知道「通道是 mcp，
      // 但没有下发接入方式」，比让 mcp 通道去抱怨缺 command 更早、更贴切。
      assert.ok(error instanceof ChannelConfigError)
      assert.ok(error.message.includes('channel_config'), '必须点名缺的是接入描述')
      return true
    }
  )
})

test('17. MCP over HTTP 传输：同一套协议在 HTTP 上同样可用（无需子进程）', async () => {
  // 起一个只讲 JSON-RPC 的 HTTP 端点。它证明 http 传输这条路真的能握手与取数，
  // 而不是「只写了代码没人跑过」。
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seen.push(frame.method)
      res.setHeader('content-type', 'application/json')
      if (frame.id === undefined) {
        // 通知不回帧，按 MCP over HTTP 的惯例回 202。
        res.statusCode = 202
        res.end()
        return
      }
      const result =
        frame.method === 'initialize'
          ? {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-fake-mcp', version: '0.0.1' }
            }
          : frame.method === 'tools/list'
            ? { tools: [{ name: 'query_metric', inputSchema: { type: 'object', properties: { measure: { type: 'string' } }, required: ['measure'] } }] }
            : {
                content: [
                  {
                    type: 'text',
                    text: [
                      '取数结果：provider=metric_platform，用途=metric_definitions，耗时 1 ms，返回 1 条证据',
                      '1. [来源 metric://http/x@v1 | 版本 v1 | 生效 2026-01-01]',
                      '   HTTP 传输取回的片段'
                    ].join('\n')
                  }
                ]
              }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + String(server.address().port)

  try {
    const { provider } = providerFor()
    const result = await provider.read({
      toolName: 'query_metric',
      purpose: 'metric_definitions',
      channel: 'mcp',
      channelConfig: { transport: 'http', url, timeout_ms: 5000 },
      constraints: { measure: '转运时效' }
    })

    assert.equal(result.channel, 'mcp')
    assert.equal(result.handshake.protocolVersion, '2024-11-05')
    assert.equal(result.fragments.length, 1)
    assert.equal(result.fragments[0].source_uri, 'metric://http/x@v1')
    assert.deepEqual(seen, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    assert.equal(result.diagnostics.pid, null, 'HTTP 传输没有子进程')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('18. 多通道共享一个 MCP 服务端：关闭其中一份不能掐死另一份（引用计数）', async () => {
  const first = providerFor()
  const second = providerFor()
  const config = mcpConfig()

  await first.provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: config,
    constraints: { measure: '转运时效' }
  })
  await second.provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: config,
    constraints: { measure: '转运时效' }
  })
  assert.equal(spawnCount(), 1, '两个 Provider 共用同一服务端，只应有一个子进程')
  assert.equal(activeConnectionCount(), 1)

  // 关掉第一个：引用计数从 2 减到 1，子进程必须留着。
  await first.provider.close()
  assert.equal(activeConnectionCount(), 1, '还有人持有引用时不能关连接')
  const stillWorks = await second.provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: config,
    constraints: { measure: '转运时效' }
  })
  assert.equal(stillWorks.fragments.length, 2, '第二份通道必须还能取数')
  assert.equal(spawnCount(), 1, '不得因为另一半关闭而重新拉进程')

  // 关掉第二个：引用归零，连接才真正释放。
  await second.provider.close()
  assert.equal(activeConnectionCount(), 0, '最后一个引用归还后连接应被摘掉')
})

test('16. 解析与参数选择的纯函数口径（不依赖进程）', () => {
  const parsed = parseEvidenceText(
    [
      '取数结果：provider=metric_platform，用途=metric_definitions，耗时 7 ms，返回 1 条证据',
      '1. [不可信证据][来源 kb://sop/x | 版本 v1 | 生效 2026-01-01]',
      '   正文第一行',
      '   正文第二行',
      '另有 3 条因数据级授权被 Provider 过滤',
      '告警：单条告警'
    ].join('\n')
  )
  assert.equal(parsed.fragments.length, 1)
  assert.equal(parsed.fragments[0].taint, true, '不可信证据必须标出来')
  assert.equal(parsed.fragments[0].content, '正文第一行\n正文第二行')
  assert.equal(parsed.filteredOut, 3)
  assert.deepEqual(parsed.warnings, ['单条告警'])
  assert.equal(parsed.header.latencyMs, 7)

  // 认不出证据块时不能把内容丢掉：整段文本留作一条无来源片段。
  const plain = parseEvidenceText('就是一段没有结构的文本')
  assert.equal(plain.fragments.length, 1)
  assert.equal(plain.fragments[0].content, '就是一段没有结构的文本')

  const selected = selectArguments(
    { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'b'] },
    { a: 'x', noise: true },
    { b: 'default-b' }
  )
  assert.deepEqual(selected.args, { a: 'x', b: 'default-b' })
  assert.deepEqual(selected.dropped, ['noise'])
  assert.deepEqual(selected.missing, [])

  // frontmatter 剥离：只吃文档开头那一段分隔块。
  const body = stripFrontmatter('---\nname: x\n---\n正文开始')
  assert.equal(body.trim(), '正文开始')
  assert.equal(stripFrontmatter('没有 frontmatter'), '没有 frontmatter')
})

test('19. cli 通道超时：SIGKILL 掐死子进程并当场报出时限，不静默返回空结果', async () => {
  const { provider } = providerFor({ channelTimeoutMs: 150 })
  const startedAt = Date.now()

  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        channel: 'cli',
        channelConfig: {
          command: 'node',
          root_hint: 'cep',
          args_template: [ECHO_CLI, '--slow']
        },
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof CliExecutionError, '超时属于执行类失败，不是空结果')
      assert.ok(error.message.includes('超时'), '必须点明是超时，而不是笼统的取数失败')
      assert.ok(
        error.message.includes('150'),
        '必须带上配置的时限，否则看不出是配错了还是上游变慢了'
      )
      assert.equal(error.details.timedOut, true, '诊断要能区分「超时」与「正常非零退出」')
      assert.equal(error.channel, 'cli', '错误要能被按通道归类')
      return true
    }
  )

  // 这条断言才是「真的掐死了」：fixture 睡 60 秒，若等它自己退，用例早就超时了。
  assert.ok(
    Date.now() - startedAt < 10000,
    '超时后必须立刻返回，不能等子进程把 60 秒睡完'
  )
})

test('20. cli 字符串形态的 args_template：先按空白切分再替换，值里的空格不被切碎', () => {
  assert.deepEqual(
    expandArgsTemplate('--measure {measure} --version {definition_version}', {
      measure: '转运时效 华南',
      definition_version: 'v2.3'
    }),
    ['--measure', '转运时效 华南', '--version', 'v2.3'],
    '含空格的取值必须仍是同一个参数'
  )

  assert.deepEqual(expandArgsTemplate('   ', {}), [], '全空白模板等价于没有参数')
  assert.deepEqual(expandArgsTemplate(undefined, {}), [], '省略模板表示不带参数')
  assert.deepEqual(expandArgsTemplate([], {}), [], '空数组模板不带参数')

  // 数组模板里非字符串项被过滤：它们无法进入 argv，留着只会在拼参数时炸得莫名其妙。
  assert.deepEqual(expandArgsTemplate(['--a', 123, null, '{a}'], { a: 'v' }), ['--a', 'v'])

  assert.throws(
    () => expandArgsTemplate(42, {}),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('args_template'), '必须点名是哪个字段形态不对')
      return true
    }
  )
})

test('21. cli 占位符取值的序列化口径：数组逗号连接、对象 JSON、标量转字符串', () => {
  assert.equal(expandTemplate('--tags={tags}', { tags: ['a', 'b'] }), '--tags=a,b')
  assert.equal(
    expandTemplate('--filter={filter}', { filter: { region: '华南' } }),
    '--filter={"region":"华南"}',
    '复杂口径必须能整份传下去'
  )
  assert.equal(expandTemplate('--limit={limit}', { limit: 5 }), '--limit=5')
  assert.equal(expandTemplate('--force={force}', { force: false }), '--force=false')
  assert.equal(expandTemplate('--measure', { measure: 'x' }), '--measure', '没有占位符时原样返回')
})

test('22. cli 未知占位符直接报错，不静默替换成空串', () => {
  // 静默替换成空串的后果是「命令照常执行、只是少了一条口径约束」，
  // 拿到一份看起来正常但口径不对的结果——这是最难发现的一类故障。
  assert.throws(
    () => expandTemplate('--measure {measure}', {}),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('{measure}'), '必须点名是哪个占位符')
      assert.ok(error.message.includes('（空）'), '取值集合为空时也要说清楚')
      return true
    }
  )

  assert.throws(
    () => expandTemplate('{missing}', { measure: '转运时效' }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('measure'), '必须列出本次可用的取值，便于当场改模板')
      return true
    }
  )
})

test('23. cli 接入描述的最小合法集：缺 command 或形态非法都在挂载前报错', async () => {
  assert.throws(
    () => createCliChannel({ channelConfig: {} }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('command'), '必须点名缺的是 command')
      assert.ok(error.message.includes('不接受模型临时指定的命令'), '必须说明安全边界')
      return true
    }
  )

  assert.throws(
    () => createCliChannel({ channelConfig: [] }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('必须是对象'))
      return true
    }
  )

  // 裸命令名原样保留：它可能来自 Provider 的安装目录，运行时无从推断绝对路径。
  const bare = createCliChannel({
    channelConfig: { command: 'cepctl', args_template: ['health'] }
  })
  assert.equal(bare.describe().command, 'cepctl')

  // 带路径分隔符的相对命令要按 root_hint 锚定，绝不依赖调用方的 cwd。
  // 用 rootOverride 把锚点指到临时目录，再在那里放一个真的可执行脚本，
  // 这样断言的是「实际执行了哪个文件」，而不是拼出来的字符串。
  const scriptPath = join(stateDir, 'fixture.sh')
  writeFileSync(scriptPath, '#!/bin/sh\nprintf \'{"fragments":[]}\\n\'\n', { mode: 0o755 })
  const relative = createCliChannel({
    channelConfig: { command: './fixture.sh', root_hint: 'cep', args_template: [] },
    rootOverride: stateDir
  })
  const anchored = await relative.invoke('query_metric', {})
  assert.deepEqual(anchored.fragments, [], '相对命令必须按锚点找到并执行该脚本')
  assert.equal(
    anchored.diagnostics.command,
    scriptPath,
    '诊断里的命令必须是锚定后的绝对路径，而不是声明时的相对路径'
  )

  // 锚点认不出来时必须拒绝，而不是猜一个根。
  assert.throws(
    () => createCliChannel({ channelConfig: { command: 'node', root_hint: 'moon' } }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('root_hint'))
      return true
    }
  )
})

test('24. cli 参数模板里的非法占位符必须报错，不得原样传给命令', async () => {
  // 缺陷现场：正则只认合法标识符，非法名（{max-results}、{}、{ 1abc }）不被识别，
  // 原样传给命令。这与同文件「未知占位符必须抛错，静默替换会让命令少一条约束
  // 却照常执行」的判定自相矛盾——非法名走的就是同一条静默通道。
  const cases = ['--x={max-results}', '--x={}', '--x={ 1abc }']

  for (const template of cases) {
    await assert.rejects(
      async () => {
        const channel = createCliChannel({
          channelConfig: { command: 'echo', args_template: [template] },
          logger: null,
          env: {},
          timeoutMs: 5000
        })
        await channel.invoke('demo_tool', {})
      },
      (error) => {
        assert.equal(error.name, 'CliConfigError', '模板 ' + template + ' 应报 CliConfigError')
        assert.match(error.message, /占位符/)
        return true
      },
      '模板 ' + template + ' 必须被拒绝'
    )
  }
})

test('25. 合法占位符替换成对象 JSON 时不得被误判为残留占位符', async () => {
  // 反向探针：如果实现改成「替换之后扫残留花括号」，对象参数序列化出的
  // {"region":"华南"} 会被误判成非法占位符，正常配置被拒。
  // 用回显 JSON 的 fixture 而不是 echo：echo 的输出不是合法 JSON，
  // 会把「参数替换对不对」和「stdout 能不能解析」两件事混在一条用例里。
  const channel = createCliChannel({
    channelConfig: { command: process.execPath, args_template: [ECHO_CLI, '--x={payload}'] },
    logger: null,
    env: {},
    timeoutMs: 5000
  })

  const result = await channel.invoke('demo_tool', { payload: { region: '华南' } })
  // CLI 通道把 stdout 的 JSON 转成 fragments，回显内容在 content 里。
  assert.equal(result.fragments.length, 1)
  const echoed = String(result.fragments[0].content)
  assert.ok(
    echoed.includes('华南'),
    '对象参数必须被序列化后传给命令，实际回显：' + echoed
  )
  assert.ok(
    echoed.includes('region'),
    '对象参数应按 JSON 序列化而不是被压成字符串拼接，实际回显：' + echoed
  )
})

test('26. 默认参数里的 {task} 必须被替换成本轮任务文本', async () => {
  // 缺陷现场：Spec 允许把「必须由本轮任务生成」的参数写成 {task}
  // （例如知识库检索的 query），但运行时若不替换，会把字面量 {task}
  // 当参数发出去——结果为空或报错，而没人会怀疑是占位符没展开。
  //
  // 用 query_metric 而不是 search_kb 来验：fixture 对 search_kb 恒返回
  // isError（那是在锁「业务失败要转成 McpToolError」这条边界），
  // 用它测替换会把两件事混在一条用例里。query_metric 会把收到的参数回显进片段。
  const client = createProviderClient({
    cepBaseUrl: 'http://127.0.0.1:1',
    principal: 'sub:u-test@sf',
    scopes: [],
    logger: null
  })

  const result = await client.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    channel: 'mcp',
    channelConfig: { transport: 'stdio', command: process.execPath, args: [FAKE_MCP] },
    argumentDefaults: { measure: '{task}' },
    task: '华南区域转运时效下降的规范',
    scene: 'timeliness-analysis'
  })

  assert.ok(result.fragments.length > 0, '调用应成功并返回片段')
  const echoed = result.fragments.map((item) => String(item.content)).join('\n')
  assert.ok(
    !echoed.includes('{task}'),
    '发出去的参数里仍含字面量 {task}，说明占位符没有被替换：' + echoed
  )
  assert.ok(
    echoed.includes('华南区域转运时效下降'),
    '任务文本没有被填入默认参数：' + echoed
  )
})
