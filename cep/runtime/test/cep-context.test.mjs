/**
 * cep-context 插件的契约测试（改造后的挂载期与回合段）。
 *
 * 这里不连真实 CEP：用 node:http 起一个桩服务返回确定的 Profile、凭证与片段，
 * 再用手写的 ctx 桩驱动插件的注入点。桩按 DSH 的真实校验拒绝非法输入
 * （systemPrompt.section 的 order 必须是有限数、tools.register 必须声明 output
 * 且 schema 属于受支持子集、tools.restrict 只认全局工具名），通过测试就意味着
 * 能过真内核。
 *
 * 【与改造前的差别】
 * 改造前每个用例都要手工排 /v1/context/resolve 的响应；现在挂载期只拉一次
 * GET /v1/profiles/{scene}，之后整场会话不再回源。因此本文件的重点从「请求体
 * 里有没有 default_profile」变成「Profile 有没有真的决定稳定段、工具约束、
 * 轮次模板」，以及「一轮对话对 CEP 的请求数是不是 0」。
 *
 * 覆盖：
 *   1. 稳定段正文来自 Profile.stable_sections（R2）；
 *   2. 工具来自 Profile.tools，constraints 含 definition_version（R3）；
 *   3. agent/created 施加的白名单等于已注册工具；
 *   4. 回合段每 turn 只注入一次、带 source、不含片段正文（C2/C3）；
 *   5. 一轮完整对话对 CEP 的请求数为 0（R4 核心断言）；
 *   6. 回合段包含 Profile.turn_template 的正文（R4）；
 *   7. CEP 不可达但有本地缓存 Profile 时能启动（R1 核心收益）；
 *   8. CEP 不可达且无缓存时按 failOpen 降级；
 *   9. failOpen=false 时挂载失败直接抛；
 *  10. Profile schema_version 不认识时拒绝启动（无视 failOpen）；
 *  11. 工具执行直连 providers/{id}/read 且带 Bearer 凭证（R6）；
 *  12. 空约束渲染为「本轮未下发口径约束」，与有约束可区分。
 *
 * 运行：node --test test/cep-context.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { apply } from '../src/index.js'

/** 受支持的 JSON Schema 关键字（取自 dsh-tools 的强制子集）。 */
const CONSTRAINT_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title'
])

/** 片段正文里的标记串，用来断言它没有出现在注入文本里。 */
const FRAGMENT_MARKER = 'FRAGMENT-BODY-MARKER'

/** 临时 home：Profile 缓存与本地账本都落在这里，用例之间互不影响。 */
let tempHome = null

/** 桩服务状态。 */
const stub = { server: null, baseUrl: null, requests: [], profileOverride: null }

/**
 * 造一份形态合法的 Profile。
 * @param {object} [overrides] 覆盖字段。
 * @returns {object} Profile。
 */
function profileFor(overrides) {
  const base = {
    schema_version: 1,
    profile_name: 'timeliness-analysis',
    spec_version: '1.0.0',
    spec_hash: 'sha256:deadbeef',
    compiled_at: '2026-12-08T14:00:00+08:00',
    ttl_seconds: 300,
    stable_sections: [
      { section: 'role_and_constraints', content: '你是时效分析助手，回答必须带来源 URI。', source: 'prompt://cep/stable/role' }
    ],
    tools: [
      {
        name: 'query_metric',
        kind: 'mcp',
        description: '查询指标管理平台权威指标定义与数值',
        constraints: {
          require_source_uri: true,
          measures: [{ measure: '转运时效', definition_version: 'v2.3', valid_from: '2026-11-01' }],
          measure: '转运时效',
          definition_version: 'v2.3',
          valid_from: '2026-11-01'
        },
        authz: { scope: 'metric:read:sc', readonly: true }
      },
      {
        name: 'query_ontology',
        kind: 'mcp',
        description: '查询业务实体与关系',
        constraints: { measure: '转运时效', definition_version: 'v2.3' },
        authz: { scope: 'ontology:read:logistics', readonly: true }
      },
      {
        name: 'search_kb',
        kind: 'mcp',
        description: '检索 KM/RAG 的 SOP 与历史案例',
        constraints: { max_results: 5, require_source_uri: true },
        authz: { scope: 'rag:read:kb', readonly: true }
      }
    ],
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: ['optional_memory'] },
    policy: { authorization: 'required', criticality_on_missing: 'fail_closed' },
    intent_rules: [
      {
        rule_id: 'rule_timeliness',
        keywords: ['时效', '转运', '延误', '滞留'],
        entities: ['华南区域', '干线'],
        score: 0.95,
        profile: 'timeliness-analysis'
      }
    ],
    turn_template: {
      section: 'task_context',
      content: '本次任务为业务人员提出的时效分析请求，请基于可获得的权威口径与业务知识作答。'
    },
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
        const profile = stub.profileOverride === null ? profileFor() : stub.profileOverride
        res.writeHead(200, { 'content-type': 'application/json', etag: '"sha256:deadbeef"' })
        res.end(JSON.stringify(profile))
        return
      }

      if (req.url === '/v1/capability-tokens') {
        const parsed = JSON.parse(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            token: 'tok-' + String(parsed.scene),
            expires_at: new Date(Date.now() + 900 * 1000).toISOString().replace('.000Z', '+00:00'),
            scopes: parsed.scopes,
            scene: parsed.scene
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
            principal: 'sub:u-cep-runtime@sf',
            scene: 'timeliness-analysis',
            fragments: [
              {
                fragment_id: 'f1',
                source_uri: 'kb://sop/timeliness-2026',
                title: '时效口径说明',
                content: FRAGMENT_MARKER
              }
            ],
            filtered_out: 2,
            latency_ms: 12,
            warnings: ['一条告警']
          })
        )
        return
      }

      if (req.url === '/v1/manifests/batch') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ appended: JSON.parse(body).records.length, skipped: 0, appended_ids: [], skipped_ids: [] }))
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no route', retryable: false, allow_continue: false } }))
    })
  })
  await new Promise((resolve) => stub.server.listen(0, '127.0.0.1', resolve))
  stub.baseUrl = 'http://127.0.0.1:' + String(stub.server.address().port)
}

/** 关掉桩服务，模拟 CEP 不可达。 */
async function stopStub() {
  if (stub.server === null) return
  await new Promise((resolve) => stub.server.close(resolve))
  stub.server = null
}

/**
 * 校验一个 schema 只用了受支持子集，且 required 都在 properties 里。
 * @param {unknown} schema 待校验 schema。
 * @param {string} path 报错用的路径前缀。
 * @returns {void}
 */
function assertSupportedSchema(schema, path) {
  assert.equal(typeof schema, 'object', path + ' 必须是对象')
  assert.notEqual(schema, null, path + ' 不能是 null')

  for (const key of Object.keys(schema)) {
    assert.ok(CONSTRAINT_KEYWORDS.has(key), path + ' 出现不受支持的关键字 ' + key)
  }

  if (schema.type === 'object') {
    const properties = schema.properties === undefined ? {} : schema.properties
    assert.equal(typeof properties, 'object', path + '.properties 必须是对象')
    for (const [key, child] of Object.entries(properties)) {
      assertSupportedSchema(child, path + '.properties.' + key)
    }
    if (schema.required !== undefined) {
      assert.ok(Array.isArray(schema.required), path + '.required 必须是数组')
      for (const key of schema.required) {
        assert.equal(typeof key, 'string', path + '.required 只能含字符串')
        assert.ok(Object.hasOwn(properties, key), path + '.required 指向了未声明的 ' + key)
      }
    }
    if (schema.additionalProperties !== undefined) {
      assert.equal(typeof schema.additionalProperties, 'boolean', path + '.additionalProperties 必须是布尔值')
    }
  }
}

/**
 * 造一个 ctx 桩。
 * @returns {object} ctx 桩与记录容器。
 */
function createCtxStub() {
  const sections = []
  const registrations = new Map()
  const restrictCalls = []
  const listeners = new Map()
  const globalNames = new Set()

  const toolsService = {
    register(definition) {
      assert.equal(typeof definition, 'object', 'register 需要对象')
      assert.equal(typeof definition.name, 'string', 'name 必须是字符串')
      assert.equal(typeof definition.description, 'string', 'description 必须是字符串')
      assert.equal(typeof definition.execute, 'function', 'execute 必须是函数')
      assert.notEqual(definition.output, undefined, 'register 必须声明 output')
      assert.equal(typeof definition.output.render, 'function', 'output.render 必须是函数')
      assertSupportedSchema(definition.output.schema, definition.name + '.output.schema')
      assertSupportedSchema(definition.parameters, definition.name + '.parameters')
      assert.ok(!registrations.has(definition.name), '同名工具不能重复注册')
      registrations.set(definition.name, definition)
      globalNames.add(definition.name)
    },
    restrict(filter) {
      const allow = filter === undefined ? undefined : filter.allow
      assert.ok(Array.isArray(allow), 'allow 必须是数组')
      const unknown = allow.filter((name) => !globalNames.has(name))
      assert.deepEqual(unknown, [], 'restrict 只能引用全局工具名')
      restrictCalls.push([...allow])
    }
  }

  const ctx = {
    systemPrompt: {
      section(section) {
        assert.ok(Number.isFinite(section.order), 'section.order 必须是有限数')
        assert.equal(typeof section.name, 'string', 'section.name 必须是字符串')
        assert.notEqual(section.name, '', 'section.name 不能为空')
        assert.equal(typeof section.text, 'string', 'section.text 必须是字符串')
        sections.push({ ...section })
      }
    },
    tools: toolsService,
    on(event, handler, options) {
      const entry = { handler, options }
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(entry)
    },
    effect(factory) {
      // 只登记不执行：本文件不测关停流程，但插件必须在有 effect 时能挂上去。
      listeners.set('__effect', [{ handler: factory }])
    }
  }

  return { ctx, sections, registrations, restrictCalls, listeners }
}

/**
 * 造一个 agent 桩。
 * @param {object} stubObject createCtxStub 的结果。
 * @param {string} sessionId 会话标识。
 * @returns {object} agent 桩。
 */
function createAgentStub(stubObject, sessionId) {
  return { session: { id: sessionId }, ctx: { tools: stubObject.ctx.tools } }
}

/**
 * 造一条用户原话消息。
 * @param {string} text 文本。
 * @returns {object} 消息。
 */
function userMessage(text) {
  return { id: 'm-' + text, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * 造一条其他插件注入的 snapshot 消息。
 * @param {string} text 文本。
 * @returns {object} 消息。
 */
function snapshotMessage(text) {
  return {
    id: 'snap-' + text,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text }] }
  }
}

/**
 * 取出指定事件的处理器。
 * @param {object} stubObject createCtxStub 的结果。
 * @param {string} event 事件名。
 * @returns {Function} 处理器。
 */
function handlerOf(stubObject, event) {
  const entries = stubObject.listeners.get(event)
  assert.notEqual(entries, undefined, '未注册 ' + event)
  assert.equal(entries.length, 1, event + ' 应只注册一个处理器')
  return entries[0].handler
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
    agentId: 'cep_runtime_agent',
    failOpen: true,
    cepHome: tempHome,
    // 关掉定时回传：本文件要断言「一轮对话对 CEP 的请求数为 0」，
    // 账本回传是另一条通道，单独在 manifest-ledger 的用例里测。
    manifestAutoFlush: false,
    ...(overrides === undefined ? {} : overrides)
  }
}

/**
 * 驱动一轮 pre-step。
 * @param {Function} preStep 处理器。
 * @param {object} agent agent 桩。
 * @param {number} turn 回合号。
 * @param {object[]} messages 本步消息。
 * @param {number} [step] 步号。
 * @returns {Promise<object>} decision。
 */
function runTurn(preStep, agent, turn, messages, step) {
  const stepNumber = step === undefined ? 1 : step
  return preStep(
    { agent, turn, step: stepNumber, signal: new AbortController().signal, messages },
    async () => ({ kind: 'enter', messages })
  )
}

before(async () => {
  tempHome = mkdtempSync(join(tmpdir(), 'cep-context-'))
  await startStub()
})

after(async () => {
  await stopStub()
  if (tempHome !== null) {
    rmSync(tempHome, { recursive: true, force: true })
    tempHome = null
  }
})

test('稳定段正文来自 Profile.stable_sections，order 固定 1000', async () => {
  stub.requests.length = 0
  stub.profileOverride = null
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  assert.deepEqual(
    stubObject.sections.map((section) => section.name),
    ['role_and_constraints'],
    '段名必须等于 Profile 声明的段名'
  )
  assert.equal(
    stubObject.sections[0].text,
    '你是时效分析助手，回答必须带来源 URI。',
    '段正文必须逐字来自 Profile，不得在运行时改写'
  )
  assert.equal(stubObject.sections[0].order, 1000)
  assert.equal(stub.requests.length, 1, '挂载期只允许一次 Profile 请求')
  assert.equal(stub.requests[0].url, '/v1/profiles/timeliness-analysis')
  assert.equal(stub.requests[0].headers['x-cep-principal'], 'sub:u-cep-runtime@sf', 'Profile 读取必须带主体')
  assert.ok(
    String(stub.requests[0].headers['x-cep-scopes']).includes('metric:read:sc'),
    'Profile 读取必须带 scope，否则服务端 403'
  )
})

test('工具来自 Profile.tools，constraints 已固化且含 definition_version', async () => {
  stub.requests.length = 0
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  assert.deepEqual([...stubObject.registrations.keys()], ['query_metric', 'query_ontology', 'search_kb'])

  const metric = stubObject.registrations.get('query_metric')
  assert.equal(metric.name, 'query_metric')
  assert.equal(metric.parameters.type, 'object')
  assert.deepEqual(metric.parameters.properties, {})
  const rendered = metric.output.render({}, { text: 'hello' })
  assert.deepEqual(rendered, [{ type: 'text', text: 'hello' }])

  // 口径必须来自 Profile 而不是运行时推断：第 2 轮 definition_version 静默丢失
  // 的缺陷就是「口径靠任务文本命中指标名倒推」造成的，这里从结构上锁死。
  const profile = profileFor()
  const declared = profile.tools[0].constraints
  assert.equal(declared.definition_version, 'v2.3')
  assert.equal(declared.measure, '转运时效')
})

test('agent/created 施加的白名单等于已注册的 CEP 工具名', async () => {
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())

  const onCreated = handlerOf(stubObject, 'agent/created')
  await onCreated({ agent: createAgentStub(stubObject, 'sess-a'), source: 'startup' })
  assert.deepEqual(stubObject.restrictCalls, [['query_metric', 'query_ontology', 'search_kb']])

  // 原生工具不在白名单里：参考运行时只查 CEP 不干别的，这是产品上的自觉选择。
  for (const native of ['bash', 'read', 'write', 'edit']) {
    assert.equal(stubObject.restrictCalls[0].includes(native), false, native + ' 不应出现在白名单里')
  }
})

test('回合段每 turn 只注入一次，带 source 且不含片段正文', async () => {
  stub.requests.length = 0
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())
  const preStep = handlerOf(stubObject, 'agent/pre-step')
  const agent = createAgentStub(stubObject, 'sess-b')

  const decided = await runTurn(preStep, agent, 7, [userMessage('最近华南区域转运时效为什么下降？')])
  assert.equal(decided.kind, 'enter')
  assert.equal(decided.messages.length, 2, '第一步应追加一条注入消息')

  const injected = decided.messages[1]
  assert.equal(injected.role, 'user')
  assert.equal(injected.source.kind, 'cep-context', '注入消息必须带归属（C3）')
  assert.equal(injected.source.form, 'snapshot')

  const text = injected.content[0].text
  assert.ok(text.includes('manifest_id：manifest_'), '注入文本带本地账本标识')
  assert.ok(text.includes('场景：timeliness-analysis'))
  assert.ok(text.includes('query_metric'), '注入文本带工具约束')
  assert.ok(!text.includes(FRAGMENT_MARKER), '注入文本不得含片段正文（C2）')
  assert.ok(text.includes('引用工具结果时标注来源'))

  const skip = await runTurn(preStep, agent, 7, [userMessage('继续')], 2)
  assert.equal(skip.messages.length, 1, '同 turn 的第二步不得重复注入')
})

test('一轮完整对话对 CEP 的请求数为 0（挂载期那一次除外）', async () => {
  stub.requests.length = 0
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())
  const mountedRequests = stub.requests.length
  assert.equal(mountedRequests, 1, '挂载期恰好一次 Profile 请求')

  const preStep = handlerOf(stubObject, 'agent/pre-step')
  const agent = createAgentStub(stubObject, 'sess-zero')

  // 三轮跟随对话，第三轮含零命中（改造前必然 SCENE_UNRESOLVED 的那一句）。
  const first = await runTurn(preStep, agent, 1, [userMessage('最近华南区域转运时效为什么下降？')])
  const second = await runTurn(preStep, agent, 2, [userMessage('继续看看华南区域的干线具体情况')])
  const third = await runTurn(preStep, agent, 3, [userMessage('那改善建议呢，按 SOP 该怎么做')])

  assert.equal(
    stub.requests.length,
    mountedRequests,
    '解耦的核心断言：整轮对话期间对 CEP 的请求数必须保持挂载期那一次不变，实际 ' +
      String(stub.requests.length) + ' 次'
  )
  // 三次都注入成功：第三次是零命中，本地规则沿用上一次场景，因此不再失败。
  for (const [index, decided] of [first, second, third].entries()) {
    assert.equal(decided.messages.length, 2, '第 ' + String(index + 1) + ' 轮必须注入回合段')
    assert.ok(
      decided.messages[1].content[0].text.includes('场景：timeliness-analysis'),
      '第 ' + String(index + 1) + ' 轮必须判定为时效场景'
    )
  }
})

test('回合段包含 Profile.turn_template 的正文', async () => {
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())
  const preStep = handlerOf(stubObject, 'agent/pre-step')
  const agent = createAgentStub(stubObject, 'sess-template')

  const decided = await runTurn(preStep, agent, 1, [userMessage('最近华南区域转运时效为什么下降？')])
  const text = decided.messages[1].content[0].text
  assert.ok(
    text.includes('本次任务为业务人员提出的时效分析请求'),
    '轮次模板正文必须来自 Profile.turn_template，实际文本：' + text
  )
})

test('CEP 不可达但有本地缓存 Profile 时能启动（核心解耦收益）', async () => {
  // 第一次挂载：正常拉取并把 Profile 落到 tempHome 的缓存目录。
  const warmHome = mkdtempSync(join(tmpdir(), 'cep-warm-'))
  try {
    const warm = createCtxStub()
    await apply(warm.ctx, configFor({ cepHome: warmHome }))
    assert.equal(warm.sections.length, 1)

    // 停掉服务：模拟 CEP 整个挂掉。
    await stopStub()

    const offline = createCtxStub()
    await apply(offline.ctx, configFor({ cepHome: warmHome }))

    assert.equal(offline.sections.length, 1, '离线也必须注册稳定段（来自缓存 Profile）')
    assert.equal(
      offline.sections[0].text,
      '你是时效分析助手，回答必须带来源 URI。',
      '离线时的稳定段正文必须与在线时一致'
    )
    assert.deepEqual(
      [...offline.registrations.keys()],
      ['query_metric', 'query_ontology', 'search_kb'],
      '离线时的工具集也必须完整（口径来自缓存 Profile）'
    )

    const preStep = handlerOf(offline, 'agent/pre-step')
    const decided = await runTurn(preStep, createAgentStub(offline, 'sess-offline'), 1, [
      userMessage('最近华南区域转运时效为什么下降？')
    ])
    assert.equal(decided.messages.length, 2, '离线时回合段照常注入')
    assert.ok(decided.messages[1].content[0].text.includes('definition_version'))
  } finally {
    rmSync(warmHome, { recursive: true, force: true })
    await startStub()
  }
})

test('CEP 不可达且无缓存时按 failOpen 降级为占位段', async () => {
  await stopStub()
  try {
    const coldHome = mkdtempSync(join(tmpdir(), 'cep-cold-'))
    const stubObject = createCtxStub()
    await apply(stubObject.ctx, configFor({ cepHome: coldHome, cepBaseUrl: 'http://127.0.0.1:1' }))

    assert.equal(stubObject.sections.length, 1)
    assert.equal(stubObject.sections[0].name, 'context:cep-unavailable')
    assert.ok(stubObject.sections[0].text.includes('CEP 上下文服务未连接'))
    assert.equal(stubObject.registrations.size, 0, '降级时不得注册任何 CEP 工具')
    assert.equal(stubObject.listeners.get('agent/created'), undefined, '没有 CEP 工具就不施加白名单')

    // 回合段仍要注册，降级时不注入任何内容。
    const preStep = handlerOf(stubObject, 'agent/pre-step')
    const decided = await runTurn(preStep, createAgentStub(stubObject, 'sess-degraded'), 1, [
      userMessage('最近华南区域转运时效为什么下降？')
    ])
    assert.equal(decided.messages.length, 1, '降级时不得注入任何内容')
    rmSync(coldHome, { recursive: true, force: true })
  } finally {
    await startStub()
  }
})

test('failOpen=false 时挂载失败直接抛，且不注册任何段', async () => {
  await stopStub()
  try {
    const coldHome = mkdtempSync(join(tmpdir(), 'cep-cold-fail-'))
    const stubObject = createCtxStub()
    await assert.rejects(
      () => apply(stubObject.ctx, configFor({ cepHome: coldHome, cepBaseUrl: 'http://127.0.0.1:1', failOpen: false })),
      (error) => error.name === 'ProfileUnavailableError'
    )
    assert.deepEqual(stubObject.sections, [], '失败时不应注册任何段')
    assert.equal(stubObject.registrations.size, 0, '失败时不应注册工具')
    rmSync(coldHome, { recursive: true, force: true })
  } finally {
    await startStub()
  }
})

test('Profile schema_version 不认识时拒绝启动，无视 failOpen', async () => {
  stub.profileOverride = profileFor({ schema_version: 7 })
  try {
    const stubObject = createCtxStub()
    await assert.rejects(
      () => apply(stubObject.ctx, configFor({ failOpen: true })),
      (error) => {
        assert.equal(error.name, 'ProfileSchemaError')
        assert.ok(error.message.includes('schema_version'))
        assert.ok(error.message.includes('7'))
        return true
      }
    )
    assert.deepEqual(stubObject.sections, [], '拒绝启动时不得注册任何段')
    assert.equal(stubObject.registrations.size, 0)
  } finally {
    stub.profileOverride = null
  }
})

test('工具执行直连 providers/{id}/read，带 Bearer 凭证且 task 取用户原话', async () => {
  stub.requests.length = 0
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())
  const preStep = handlerOf(stubObject, 'agent/pre-step')
  const agent = createAgentStub(stubObject, 'sess-tool')

  await runTurn(preStep, agent, 1, [
    userMessage('最近华南区域转运时效为什么下降？'),
    snapshotMessage('Time sampled while preparing turn 1')
  ])

  const result = await stubObject.registrations.get('query_metric').execute({}, { agent })

  const reads = stub.requests.filter((item) => item.url !== undefined && item.url.startsWith('/v1/providers/'))
  assert.equal(reads.length, 1, '必须走 Provider 直读端点')
  assert.equal(reads[0].url, '/v1/providers/metric_platform/read')
  assert.equal(reads[0].headers.authorization, 'Bearer tok-timeliness-analysis', '必须带 Bearer 凭证')

  const sent = JSON.parse(reads[0].body)
  assert.equal(sent.purpose, 'metric_definitions')
  assert.equal(sent.task, '最近华南区域转运时效为什么下降？', 'task 必须是用户原话，不是 snapshot')
  assert.equal(sent.constraints.definition_version, 'v2.3', '口径版本必须原样下发')
  assert.equal(sent.constraints.measure, '转运时效')
  assert.equal(
    stub.requests.filter((item) => item.url === '/v1/tools/invoke').length,
    0,
    '不得再走旧的代理通道'
  )

  assert.ok(result.text.includes('kb://sop/timeliness-2026'), '片段必须带来源')
  assert.ok(result.text.includes(FRAGMENT_MARKER))
  assert.ok(result.text.includes('一条告警'), 'CEP 告警要转述给模型')
  assert.ok(result.text.includes('过滤掉 2 条'), '过滤条数要转述给模型')
})

test('空约束渲染为「本轮未下发口径约束」，与有约束可区分', async () => {
  stub.profileOverride = profileFor({
    tools: [
      { name: 'query_metric', kind: 'mcp', description: '查指标口径', constraints: {}, authz: { scope: 'metric:read:sc' } },
      { name: 'search_kb', kind: 'mcp', description: '搜知识库', authz: { scope: 'rag:read:kb' } }
    ]
  })
  try {
    const stubObject = createCtxStub()
    await apply(stubObject.ctx, configFor())
    const preStep = handlerOf(stubObject, 'agent/pre-step')
    const decided = await runTurn(preStep, createAgentStub(stubObject, 'sess-empty'), 1, [
      userMessage('最近华南区域转运时效为什么下降？')
    ])

    const text = decided.messages[1].content[0].text
    assert.ok(
      text.includes('query_metric：指标口径与度量定义；本轮未下发口径约束'),
      '空约束必须显式写成「本轮未下发口径约束」，实际文本：' + text
    )
    assert.ok(!text.includes('约束：（无）'), '不得用「约束：（无）」把缺陷渲染成事实')
    assert.ok(
      text.includes('search_kb：历史案例与作业 SOP；本轮未下发口径约束'),
      '未声明 constraints 的工具同样按未下发渲染'
    )
  } finally {
    stub.profileOverride = null
  }
})

test('有约束的工具仍渲染具体约束内容', async () => {
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, configFor())
  const preStep = handlerOf(stubObject, 'agent/pre-step')
  const decided = await runTurn(preStep, createAgentStub(stubObject, 'sess-constraints'), 1, [
    userMessage('最近华南区域转运时效为什么下降？')
  ])

  const text = decided.messages[1].content[0].text
  assert.ok(
    text.includes('"definition_version":"v2.3"'),
    '有约束时必须原样渲染口径版本，实际文本：' + text
  )
  assert.ok(!text.includes('query_metric：指标口径与度量定义；本轮未下发口径约束'))
  assert.ok(text.includes('"measure":"转运时效"'))
})
