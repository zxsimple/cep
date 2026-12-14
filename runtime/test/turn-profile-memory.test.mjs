/**
 * 多轮对话的场景沿用与本地账本的验收测试（R5 与 R7 的插件级验收）。
 *
 * 【要锁住的缺陷】
 * 改造前同一会话三轮：
 *   第 1 轮「最近华南区域转运时效为什么下降？」  命中，OK
 *   第 2 轮「继续看看华南区域的干线具体情况」    命中，OK
 *   第 3 轮「那改善建议呢，按 SOP 该怎么做」      零命中，SCENE_UNRESOLVED
 * 根因是「每轮只拿当前这一句去命中意图规则」。改造后意图规则随 Profile 下到
 * 运行时，零命中时沿用上一次成功解析的场景，因此第三句不再失败。
 *
 * 【本文件断言什么】
 *  1. 第三轮零命中时仍按第一轮的场景注入（插件级，看到的是注入文本）；
 *  2. 首轮零命中时用配置场景（挂载期 sceneHint 的兜底）；
 *  3. 命中其他场景规则、且本地有该场景缓存 Profile 时切换，注入的轮次模板与
 *     工具约束都来自新 Profile；
 *  4. 命中其他场景但本地没有缓存时 Fail Closed：本轮不注入口径，产出一条
 *     blocked 账本记录，并提示如何按新场景分析；
 *  5. 每次成功组装都在本地账本落一行，manifest_id 与注入文本里的标识一致；
 *  6. 场景切换后账本的 profile 字段跟着切换。
 *
 * 【为什么用桩 CEP 而不是真实服务】
 * 这里要断言的粒度是「某一轮注入了哪份 Profile 的模板」「账本里写了什么」，
 * 属于运行时侧契约。桩服务能把两个场景的 Profile 分别固定下来，比真实服务更
 * 适合逐条读取；真实服务负责证明服务端真的按 Spec 编译出这份产物，那条链路
 * 由 spec-switch 的验收覆盖。
 *
 * 运行：node --test test/turn-profile-memory.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { apply } from '../src/index.js'

/** 桩服务状态。 */
const stub = { server: null, baseUrl: null, requests: [], profiles: new Map() }

/**
 * 造一份 Profile。
 *
 * 两个场景共用同一套形状，只把名字、模板正文与工具约束换掉——这样断言
 * 「注入的是哪一份 Profile」时，看模板正文就够了。
 * @param {string} scene 场景名。
 * @param {object} [overrides] 覆盖字段。
 * @returns {object} Profile。
 */
function profileFor(scene, overrides) {
  const isComplaint = scene === 'complaint-analysis'
  const base = {
    schema_version: 1,
    profile_name: scene,
    spec_version: '1.0.0',
    spec_hash: 'sha256:' + scene,
    compiled_at: '2026-12-08T14:00:00+08:00',
    ttl_seconds: 300,
    stable_sections: [
      {
        section: 'role_and_constraints',
        content: isComplaint ? '你是客诉分析助手。' : '你是时效分析助手。',
        source: 'prompt://cep/stable/role'
      }
    ],
    tools: isComplaint
      ? [
          {
            name: 'query_metric',
            kind: 'mcp',
            description: '查指标口径',
            constraints: { measure: '客诉量', definition_version: 'v1.1' },
            authz: { scope: 'metric:read:sc', readonly: true }
          },
          {
            name: 'search_kb',
            kind: 'mcp',
            description: '搜知识库',
            constraints: { max_results: 3 },
            authz: { scope: 'rag:read:kb', readonly: true }
          }
        ]
      : [
          {
            name: 'query_metric',
            kind: 'mcp',
            description: '查指标口径',
            constraints: { require_source_uri: true, measure: '转运时效', definition_version: 'v2.3' },
            authz: { scope: 'metric:read:sc', readonly: true }
          },
          {
            name: 'query_ontology',
            kind: 'mcp',
            description: '查业务语义',
            constraints: { measure: '转运时效', definition_version: 'v2.3' },
            authz: { scope: 'ontology:read:logistics', readonly: true }
          },
          {
            name: 'search_kb',
            kind: 'mcp',
            description: '搜知识库',
            constraints: { max_results: 5 },
            authz: { scope: 'rag:read:kb', readonly: true }
          }
        ],
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: [] },
    policy: { authorization: 'required' },
    intent_rules: isComplaint
      ? [
          {
            rule_id: 'rule_complaint',
            keywords: ['客诉', '投诉', '工单'],
            entities: ['投诉工单'],
            score: 0.9,
            profile: 'complaint-analysis'
          }
        ]
      : [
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
        ],
    turn_template: {
      section: 'task_context',
      content: isComplaint
        ? '本次任务为客诉根因分析请求，请基于客诉口径作答。'
        : '本次任务为业务人员提出的时效分析请求，请基于可获得的权威口径与业务知识作答。'
    },
    fail_closed: { on_critical_missing: true, on_measure_conflict: 'fail_closed' }
  }
  return { ...base, ...(overrides === undefined ? {} : overrides) }
}

/**
 * 起桩服务。
 * @returns {Promise<void>} 监听完成。
 */
async function startStub() {
  stub.profiles.set('timeliness-analysis', profileFor('timeliness-analysis'))
  stub.profiles.set('complaint-analysis', profileFor('complaint-analysis'))

  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      stub.requests.push({ method: req.method, url: req.url, body })

      if (req.method === 'GET' && req.url !== undefined && req.url.startsWith('/v1/profiles/')) {
        const scene = decodeURIComponent(req.url.slice('/v1/profiles/'.length))
        const profile = stub.profiles.get(scene)
        if (profile === undefined) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { code: 'PROFILE_NOT_FOUND', message: '无此场景', retryable: false, allow_continue: false }
            })
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', etag: '"' + profile.spec_hash + '"' })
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
            scene: null,
            fragments: [{ source_uri: 'kb://sop/x', title: '口径说明', content: '片段正文' }],
            filtered_out: 0,
            latency_ms: 8,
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
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: '无路由' } }))
    })
  })
  await new Promise((resolve) => stub.server.listen(0, '127.0.0.1', resolve))
  stub.baseUrl = 'http://127.0.0.1:' + String(stub.server.address().port)
}

/** 关掉桩服务。 */
async function stopStub() {
  if (stub.server === null) return
  await new Promise((resolve) => stub.server.close(resolve))
  stub.server = null
}

/**
 * 造一个够用的 ctx 桩（只收段、工具与事件监听）。
 * @returns {object} ctx 桩与记录容器。
 */
function createCtxStub() {
  const sections = []
  const registrations = new Map()
  const listeners = new Map()

  const ctx = {
    systemPrompt: {
      section(section) {
        assert.equal(typeof section.name, 'string')
        assert.equal(typeof section.text, 'string')
        assert.ok(Number.isFinite(section.order), 'section.order 必须是有限数')
        sections.push({ ...section })
      }
    },
    tools: {
      register(definition) {
        assert.equal(typeof definition.name, 'string')
        assert.equal(typeof definition.execute, 'function')
        assert.notEqual(definition.output, undefined, 'register 必须声明 output')
        registrations.set(definition.name, definition)
      },
      restrict() {
        // 白名单语义不由本文件断言：这里只要不抛就够。
      }
    },
    on(event, handler, options) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push({ handler, options })
    }
  }

  return { ctx, sections, registrations, listeners }
}

/**
 * 取出 agent/pre-step 处理器。
 * @param {object} stubObject createCtxStub 的结果。
 * @returns {Function} 处理器。
 */
function preStepOf(stubObject) {
  const entries = stubObject.listeners.get('agent/pre-step')
  assert.notEqual(entries, undefined, '未注册 agent/pre-step')
  assert.equal(entries.length, 1, 'agent/pre-step 应只注册一个处理器')
  return entries[0].handler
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
 * 造一个 agent 桩。
 * @param {string} sessionId 会话标识。
 * @returns {object} agent 桩。
 */
function createAgent(sessionId) {
  return { session: { id: sessionId }, ctx: { tools: {} } }
}

/**
 * 挂载插件。
 * @param {object} options cepHome、sceneHint 等。
 * @returns {Promise<object>} ctx 桩与处理器。
 */
async function mount(options) {
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, {
    cepBaseUrl: stub.baseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
    sceneHint: options.sceneHint === undefined ? 'timeliness-analysis' : options.sceneHint,
    agentId: 'cep_runtime_agent',
    failOpen: true,
    cepHome: options.cepHome,
    manifestAutoFlush: false
  })
  return { stubObject, preStep: preStepOf(stubObject) }
}

/**
 * 驱动一轮 pre-step（step=1），返回注入文本。
 * @param {Function} preStep 处理器。
 * @param {object} agent agent 桩。
 * @param {number} turn 回合号。
 * @param {string} text 本轮用户原话。
 * @returns {Promise<{decided: object, text: string}>} decision 与注入文本。
 */
async function runTurn(preStep, agent, turn, text) {
  const messages = [userMessage(text)]
  const decided = await preStep(
    { agent, turn, step: 1, signal: new AbortController().signal, messages },
    async () => ({ kind: 'enter', messages })
  )
  const injected = decided.messages.length > 1 ? decided.messages[decided.messages.length - 1] : null
  return { decided, text: injected === null ? '' : injected.content[0].text }
}

/**
 * 读某个 home 下账本的全部记录（按文件遍历，不看时间）。
 * @param {string} home 隔离 home。
 * @returns {object[]} 记录数组。
 */
function readLedger(home) {
  const root = join(home, 'manifests')
  const records = []
  let days = []
  try {
    days = readdirSync(root)
  } catch {
    return records
  }
  for (const day of days) {
    const dayDir = join(root, day)
    let files = []
    try {
      files = readdirSync(dayDir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue
      const lines = readFileSync(join(dayDir, file), 'utf8').trim().split('\n')
      for (const line of lines) {
        if (line.trim() === '') continue
        records.push(JSON.parse(line))
      }
    }
  }
  return records
}

before(startStub)

after(async () => {
  await stopStub()
})

test('第三轮零命中沿用第一轮场景，不再失败', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-follow-'))
  try {
    const { preStep } = await mount({ cepHome: home })
    const agent = createAgent('sess-follow-up')

    const first = await runTurn(preStep, agent, 1, '最近华南区域转运时效为什么下降？')
    assert.ok(first.text.includes('场景：timeliness-analysis'), '第一轮命中时效场景')
    assert.equal(first.decided.messages.length, 2)

    const second = await runTurn(preStep, agent, 2, '继续看看华南区域的干线具体情况')
    assert.ok(second.text.includes('场景：timeliness-analysis'))

    // 第三句不含任何关键词与实体：改造前这一句必然 SCENE_UNRESOLVED。
    const third = await runTurn(preStep, agent, 3, '那改善建议呢，按 SOP 该怎么做')
    assert.equal(third.decided.messages.length, 2, '第三轮必须照常注入')
    assert.ok(third.text.includes('场景：timeliness-analysis'), '必须沿用第一轮解析出的场景')
    assert.ok(third.text.includes('"definition_version":"v2.3"'), '口径约束不得因为零命中而丢失')

    // 光看注入文本分不清「沿用记忆」与「用配置兜底」——本例的配置场景恰好也是
    // timeliness-analysis。因此必须看账本的解析来源：第三轮必须是 memory。
    const records = readLedger(home)
    const followed = records.find(
      (item) => item.decisions !== undefined && item.decisions !== null &&
        item.decisions.resolution !== undefined && item.decisions.resolution.reason === 'memory'
    )
    assert.notEqual(followed, undefined, '第三轮必须留下一条 reason=memory 的账本记录')
    assert.equal(followed.profile, 'timeliness-analysis', '账本口径必须与第一轮相同')
    assert.equal(followed.resolved_by, 'agent_default', '沿用的账本口径必须是 agent_default')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('首轮零命中时用配置场景兜底', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-cold-'))
  try {
    const { preStep } = await mount({ cepHome: home })
    const agent = createAgent('sess-first-turn')

    const first = await runTurn(preStep, agent, 1, '帮我看点东西')
    assert.equal(first.decided.messages.length, 2, '零命中也要注入（用配置场景兜底）')
    assert.ok(first.text.includes('场景：timeliness-analysis'), '必须回落到配置场景 sceneHint')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('命中其他场景且本地有缓存 Profile 时切换，模板与约束来自新 Profile', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-switch-'))
  try {
    // 先让客诉场景的 Profile 落到同一个 home：模拟「本机曾经挂载过这个场景」。
    const warm = await mount({ cepHome: home, sceneHint: 'complaint-analysis' })
    assert.ok(warm.stubObject.sections[0].text.includes('客诉'), '预热用的确实是客诉 Profile')

    const { preStep } = await mount({ cepHome: home, sceneHint: 'timeliness-analysis' })
    const agent = createAgent('sess-scene-switch')

    const first = await runTurn(preStep, agent, 1, '最近华南区域转运时效为什么下降？')
    assert.ok(first.text.includes('时效分析请求'), '第一轮用时效模板')

    // 用户在第二轮真换话题：命中客诉规则，且本地有客诉 Profile 缓存，因此切换。
    const switched = await runTurn(preStep, agent, 2, '顺便看看华南的客诉集中投诉根因')
    assert.equal(switched.decided.messages.length, 2)
    assert.ok(switched.text.includes('场景：complaint-analysis'), '必须切到客诉场景')
    assert.ok(switched.text.includes('客诉根因分析请求'), '轮次模板必须来自客诉 Profile')
    assert.ok(switched.text.includes('"definition_version":"v1.1"'), '口径必须来自客诉 Profile')

    // 切换后零命中沿用新场景，而不是回退到旧场景。
    const followUp = await runTurn(preStep, agent, 3, '那改善建议呢')
    assert.ok(followUp.text.includes('场景：complaint-analysis'), '零命中必须沿用最近一次成功的场景')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('命中其他场景但本地无缓存时 Fail Closed，不注入错场景的口径', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-blocked-'))
  try {
    // 只挂载时效场景，客诉场景没有缓存。
    const { preStep } = await mount({ cepHome: home, sceneHint: 'timeliness-analysis' })
    const agent = createAgent('sess-blocked')

    const blocked = await runTurn(preStep, agent, 1, '看看华南的客诉集中投诉根因')
    assert.equal(blocked.decided.messages.length, 2, '拦截也要注入一条说明')
    assert.ok(blocked.text.includes('complaint-analysis'), '必须点名任务指向的场景')
    assert.ok(blocked.text.includes('本地没有'), '必须说明缺的是本地缓存')
    assert.ok(blocked.text.includes('本轮不注入任何工具约束'), '必须显式声明本轮不注入口径')
    assert.ok(!blocked.text.includes('时效分析请求'), '不得把当前场景的模板塞给新场景的问题')
    assert.ok(!blocked.text.includes('definition_version'), '不得注入任何口径约束')
    assert.ok(blocked.text.includes('sceneHint'), '必须给出可执行的处置方式')

    // 账本里必须留下一条 blocked 记录。
    const records = readLedger(home)
    assert.equal(records.length, 1)
    assert.equal(records[0].outcome, 'blocked')
    assert.equal(records[0].error.code, 'SCENE_PROFILE_UNAVAILABLE')
    assert.deepEqual(records[0].tools_supplied, [], '拦截时不得记录任何已下发工具')
    assert.ok(records[0].decisions.degraded.includes('scene_profile_unavailable'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('每次成功组装都在本地账本落一行，manifest_id 与注入文本一致', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-ledger-'))
  try {
    const { preStep } = await mount({ cepHome: home })
    const agent = createAgent('sess-ledger')

    const first = await runTurn(preStep, agent, 1, '最近华南区域转运时效为什么下降？')
    const second = await runTurn(preStep, agent, 2, '那改善建议呢')

    const records = readLedger(home)
    assert.equal(records.length, 2, '两轮组装必须写两条账本记录')

    const ids = records.map((item) => item.manifest_id).sort()
    for (const id of ids) {
      assert.ok(id.startsWith('manifest_'), '标识前缀与线上规范一致')
    }
    for (const result of [first, second]) {
      const matched = ids.some((id) => result.text.includes('manifest_id：' + id))
      assert.equal(matched, true, '注入文本里的 manifest_id 必须能在账本里找到对应记录')
    }
    for (const record of records) {
      assert.equal(record.outcome, 'success')
      assert.equal(record.profile, 'timeliness-analysis')
      assert.equal(record.spec_version, '1.0.0')
      assert.equal(record.runtime_usage, null)
      assert.equal(record.tools_supplied.length, 3, '三个工具都要进账本')
      assert.equal(
        record.tools_supplied.find((tool) => tool.name === 'query_metric').constraints.definition_version,
        'v2.3',
        '口径版本必须进账本'
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('场景切换后账本的 profile 字段跟着切换', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cep-turn-ledger-switch-'))
  try {
    await mount({ cepHome: home, sceneHint: 'complaint-analysis' })
    const { preStep } = await mount({ cepHome: home, sceneHint: 'timeliness-analysis' })
    const agent = createAgent('sess-ledger-switch')

    await runTurn(preStep, agent, 1, '最近华南区域转运时效为什么下降？')
    await runTurn(preStep, agent, 2, '顺便看看华南的客诉集中投诉根因')

    const records = readLedger(home)
    assert.equal(records.length, 2)
    const profiles = records.map((item) => item.profile).sort()
    assert.deepEqual(profiles, ['complaint-analysis', 'timeliness-analysis'], '两条记录的 profile 必须各自对应本轮场景')

    const complaint = records.find((item) => item.profile === 'complaint-analysis')
    assert.equal(complaint.spec_version, '1.0.0')
    assert.equal(complaint.decisions.resolution.reason, 'intent_rules', '切换依据必须是意图规则命中')
    assert.ok(
      complaint.tools_supplied.length === 2,
      '客诉 Profile 只声明两个工具，账本不得记三个'
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
