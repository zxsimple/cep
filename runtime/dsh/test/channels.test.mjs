/**
 * 按通道接入 Provider 的宿主级验收测试（apply 装配）。
 *
 * 【本文件测什么、不测什么】
 * 通道本身的协议行为（握手、tools/list、崩溃重拉、参数模板、错误包装）现在由 SDK
 * 的执行器负责，测试跟着下沉到 channels-sdk.test.mjs，直接对着 sdk-ts 断言。
 * 留在本文件的是「宿主装配」这一层：Profile 声明的通道，经过 apply 之后
 *
 *   1. mcp 工具真的被注册，执行时真的拉起子进程并取回片段；
 *   2. skill 通道的正文真的进了稳定段，且不产生可调用工具；
 *   3. 未声明通道（旧 Profile）真的回到 providers/{id}/read 直读路径；
 *   4. 认不出的通道被跳过并告警，其余工具不受影响；
 *   5. Skill 被当成取数通道调用时明确报错（读入口的边界守卫）。
 *
 * 这样拆的理由是可移植性：前一组行为换宿主也不变（所以属 SDK），后一组只对 DSH
 * 的 ctx.systemPrompt / ctx.tools 成立（所以属适配器）。
 *
 * 运行：node --test test/channels.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

import { apply } from '../src/index.js'
import { SkillNotInvocableError, createProviderClient } from '../src/provider.js'
import { shutdownAllMcp } from '../src/sdk.js'

/** 测试替身路径：相对仓库根的路径，用来证明运行时按自身位置锚定而不写死绝对路径。 */
const FAKE_MCP = 'runtime/dsh/test/fixtures/fake-mcp-server.mjs'
const FAKE_SKILL = 'runtime/dsh/test/fixtures/skill/SKILL.md'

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

before(async () => {
  await startStub()
})

after(async () => {
  // 通道连接是模块级注册表：不显式关掉，测试进程会因为这个子进程的句柄一直不退出。
  await shutdownAllMcp()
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
  await shutdownAllMcp()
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
  // 挂载期不能因为一个工具通道写错就整体起不来：跳过它并告警，其余工具照常。
  const brokenTools = profileFor().tools.map((tool) =>
    tool.name === 'query_metric' ? { ...tool, channel: 'grpc' } : tool
  )
  stub.profile = profileFor({ tools: brokenTools })
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  assert.ok(!stubObject.registrations.has('query_metric'), '通道认不出的工具必须跳过')
  assert.ok(stubObject.registrations.has('search_kb'), '其余工具不受影响')
  assert.ok(
    stubObject.warns.some((text) => text.includes('grpc') && text.includes('本运行时不认识')),
    '必须留告警，否则模型会以为这个能力不存在'
  )
  assert.equal(spawnCount(), 0)
  stub.profile = null
})

test('12. Skill 通道被当成取数通道调用时，明确说明「只提供行为指引」', async () => {
  const provider = createProviderClient({
    transport: {
      request: async () => {
        throw new Error('本用例不应走 HTTP 通道')
      }
    },
    providerByTool: {},
    logger: { info: () => {}, warn: () => {} }
  })

  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_memory',
        purpose: 'relevant_memory',
        channel: 'skill',
        constraints: {}
      }),
    (error) => {
      assert.ok(error instanceof SkillNotInvocableError)
      assert.ok(error.message.includes('只提供行为指引，不提供取数'), '必须把边界说清楚')
      return true
    }
  )
})
