/**
 * 离线 Profile 与 TTL 过期的验收测试（AT-005 / AT-006）。
 *
 * 【为什么这两条用例落在运行时而不是评测集 cases 里】
 * 评测执行器（service/cep/eval/runner.py）是「服务端进程内」的执行器：它自己就是
 * CEP，构造不出「CEP 不可达」这个前置条件；它也没有缓存层，「TTL 过期」在服务端
 * 无从谈起。这两件事都是运行时客户端（profile-client）的行为，硬塞进评测集只能
 * 伪造一个碰巧能过的场景，而评测集自己的注释已经写明「不伪造可执行的用例」。
 * 因此按交付约定改在 runtime/test 里用真实单测表达，配置侧在
 * config/eval/timeliness-regression.yaml 的覆盖说明里互相指引。
 *
 * 【两条用例各自锁住什么】
 *   AT-005 offline_profile：CEP 不可达时，只要本地落过一份缓存 Profile，运行时
 *     仍能完成一次分析——挂载成功（来源为 offline_cache，且 stderr 有明确告警）、
 *     回合段照常注入场景与口径（definition_version 不得丢）、本地账本落一行
 *     outcome=success。这是「把场景配置编译成 Profile 下发」的核心收益，必须能
 *     演示，否则解耦只是一句口号。
 *   AT-006 profile_stale：Profile 超过 ttl_seconds 后必须刷新，不得静默沿用。
 *     分两支钉住：
 *       a) CEP 可达：超期后重新挂载必须带旧 ETag 回源做条件请求，服务端给出新
 *          产物时必须采纳并覆盖本地缓存（而不是直接吃内存或磁盘里的旧产物）；
 *       b) CEP 不可达：只能沿用缓存，但必须显式告警（含 ttl 秒数与「已超出」），
 *          并把这次挂载标成离线来源——静默沿用等于拿过期口径冒充当前口径。
 *
 * 【本文件不覆盖的缺口（已作为缺陷交回业务侧，不写成恒错用例）】
 * 会话运行期不检查 TTL：Profile 仅在挂载期取一次，之后的每一轮都不做新鲜度判断；
 * 场景切换路径 readCached 也不做 TTL 判断与告警。详见返回里的缺陷清单。
 *
 * 运行：node --test test/offline-profile.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { apply } from '../src/index.js'

/** 一个必然连不上的地址：模拟 CEP 整体不可达（不是 403 这种业务拒绝）。 */
const DEAD_BASE_URL = 'http://127.0.0.1:1'

/** 场景名：当前唯一已发布的时效分析场景。 */
const SCENE = 'timeliness-analysis'

/** 桩服务状态：profiles 可按用例替换，requests 记录真实收到的请求。 */
const stub = { server: null, baseUrl: null, requests: [], profiles: new Map() }

/**
 * 造一份形态合法的 Profile。
 *
 * 工具约束里带 definition_version 是有意的：改造前第二轮就丢过这个字段，它是
 * 「口径有没有跟着 Profile 下发」最直接的观测点。
 * @param {string} scene 场景名。
 * @param {object} [overrides] 覆盖字段，用于构造「配置已变更」的第二版产物。
 * @returns {object} Profile。
 */
function profileFor(scene, overrides) {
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
        content: '你是时效分析助手。',
        source: 'prompt://cep/stable/role'
      }
    ],
    tools: [
      {
        name: 'query_metric',
        kind: 'mcp',
        description: '查指标口径',
        constraints: { require_source_uri: true, measure: '转运时效', definition_version: 'v2.3' },
        authz: { scope: 'metric:read:sc', readonly: true }
      }
    ],
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: [] },
    policy: { authorization: 'required' },
    intent_rules: [
      {
        rule_id: 'rule_timeliness',
        keywords: ['时效', '转运', '延误', '滞留'],
        entities: ['华南区域', '干线'],
        score: 0.95,
        profile: scene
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
 * 起桩服务：只实现运行时挂载与回合段需要的两个端点。
 *
 * 幂等：已经起着就直接返回。用例之间会停服务模拟「CEP 不可达」，所以每条
 * 需要网络的用例必须先确保它又起来了。同时重置 profiles，避免上一条用例改过的
 * 产物串到下一条。
 * @returns {Promise<void>} 监听完成。
 */
async function startStub() {
  if (stub.server !== null) {
    stub.profiles.set(SCENE, profileFor(SCENE))
    return
  }
  stub.profiles.set(SCENE, profileFor(SCENE))

  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      stub.requests.push({ method: req.method, url: req.url, headers: req.headers, body })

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

/**
 * 关掉桩服务（模拟 CEP 不可达）。
 * @returns {Promise<void>} 关闭完成。
 */
async function stopStub() {
  if (stub.server === null) return
  await new Promise((resolve) => stub.server.close(resolve))
  stub.server = null
}

/**
 * 截获 stderr：离线告警与装配结论都直写 process.stderr。
 * @returns {{stop: Function}} stop 返回期间收集到的全部文本。
 */
function captureStderr() {
  const original = process.stderr.write
  const lines = []
  process.stderr.write = (chunk) => {
    lines.push(String(chunk))
    return true
  }
  return {
    stop() {
      process.stderr.write = original
      return lines.join('')
    }
  }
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
        sections.push({ ...section })
      }
    },
    tools: {
      register(definition) {
        assert.equal(typeof definition.name, 'string')
        assert.equal(typeof definition.execute, 'function')
        registrations.set(definition.name, definition)
      },
      restrict() {
        // 白名单语义由 turn-profile-memory 覆盖，这里只要不抛就够。
      }
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push({ handler })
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
 * @param {object} options cepHome 与 cepBaseUrl。
 * @returns {Promise<object>} ctx 桩与处理器。
 */
async function mount(options) {
  const stubObject = createCtxStub()
  await apply(stubObject.ctx, {
    cepBaseUrl: options.cepBaseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
    sceneHint: SCENE,
    agentId: 'cep_runtime_agent',
    failOpen: true,
    cepHome: options.cepHome,
    httpTimeoutMs: 3000,
    manifestAutoFlush: false
  })
  return { stubObject, preStep: preStepOf(stubObject) }
}

/**
 * 驱动一轮 pre-step，返回注入文本。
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
 * 从注入文本里取回 manifest_id。
 * @param {string} text 注入文本。
 * @returns {string|null} 标识；取不到时为 null。
 */
function manifestIdOf(text) {
  const matched = /manifest_id：(\S+)/.exec(text)
  return matched === null ? null : matched[1]
}

/**
 * 读某个 home 下账本的全部记录。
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

/**
 * 把磁盘缓存里的缓存时刻改到过去，模拟「这份缓存已经很旧」。
 *
 * 不走伪造：直接改缓存文件（与真实落盘同一份结构），再让新实例冷启动去读它。
 * @param {string} home 隔离 home。
 * @param {string} scene 场景名。
 * @param {number} ageMs 距今多少毫秒。
 * @returns {string} 改写后的缓存时刻。
 */
function ageCache(home, scene, ageMs) {
  const target = join(home, 'profiles', scene + '.json')
  const parsed = JSON.parse(readFileSync(target, 'utf8'))
  const staleAt = new Date(Date.now() - ageMs).toISOString()
  // 缓存格式由 SDK 的 fetchProfile 决定（键名 fetchedAt）：改缓存时刻必须按同一份格式写，
  // 否则读到的是「刚拉取」而不是「很久以前」，这条用例就退化成恒真。
  parsed.fetchedAt = staleAt
  delete parsed.fetched_at
  writeFileSync(target, JSON.stringify(parsed), 'utf8')
  return staleAt
}

before(startStub)

after(async () => {
  await stopStub()
})

test('AT-005 offline_profile：CEP 不可达时用缓存 Profile 仍能完成一次分析', async () => {
  await startStub()
  const home = mkdtempSync(join(tmpdir(), 'cep-offline-profile-'))
  try {
    // ① 联网挂载一次，把 Profile 落到本地缓存。这一步是「预热」。
    const warm = await mount({ cepHome: home, cepBaseUrl: stub.baseUrl })
    const warmTurn = await runTurn(warm.preStep, createAgent('sess-warm'), 1, '分析华南区域本周转运时效下降的原因')
    assert.ok(warmTurn.text.includes('场景：' + SCENE), '联网挂载后应命中时效场景')

    // ② 关掉 CEP：从这里开始，任何回源请求都会连接失败。
    await stopStub()

    // ③ 同一份 home 冷启动：内存缓存为空，只剩磁盘缓存。
    const captured = captureStderr()
    let offline
    let stderrText = ''
    try {
      offline = await mount({ cepHome: home, cepBaseUrl: DEAD_BASE_URL })
    } finally {
      stderrText = captured.stop()
    }
    assert.ok(stderrText.includes('CEP 不可达'), '离线启动必须打出可检索的告警，实际：' + stderrText)
    assert.ok(stderrText.includes('本地缓存 Profile'), '告警必须说明正在用本地缓存')
    assert.ok(stderrText.includes('来源=offline_cache'), '装配结论必须标明来源是离线缓存')

    // ④ 关键断言：离线状态下仍能完成一次分析（不是「能挂起来」就完事）。
    const agent = createAgent('sess-offline')
    const turn = await runTurn(offline.preStep, agent, 1, '分析华南区域本周转运时效下降的原因')
    assert.equal(turn.decided.messages.length, 2, '离线状态也必须注入回合段')
    assert.ok(turn.text.includes('场景：' + SCENE), '场景必须来自缓存 Profile')
    assert.ok(
      turn.text.includes('"definition_version":"v2.3"'),
      '口径常量必须随缓存 Profile 一起下发，不能在离线时丢掉'
    )

    // ⑤ 本地账本必须留下这次分析：离线也要可审计。
    const manifestId = manifestIdOf(turn.text)
    assert.notEqual(manifestId, null, '回合段必须带可回指的 manifest_id')
    const offlineRecord = readLedger(home).find((item) => item.manifest_id === manifestId)
    assert.notEqual(offlineRecord, undefined, '离线完成的分析必须落本地账本')
    assert.equal(offlineRecord.outcome, 'success', '离线完成的分析应记为 success')
    assert.equal(offlineRecord.profile, SCENE)
    assert.equal(offlineRecord.principal_ref, 'sub:u-cep-runtime@sf', '账本主体必须与配置一致')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('AT-006 profile_stale：缓存超过 TTL 后必须回源刷新，不得静默沿用', async () => {
  await startStub()
  const home = mkdtempSync(join(tmpdir(), 'cep-stale-refresh-'))
  try {
    // ① 预热到磁盘，并把缓存时刻改到 10 分钟前（ttl_seconds=300，必然超期）。
    const warm = await mount({ cepHome: home, cepBaseUrl: stub.baseUrl })
    await runTurn(warm.preStep, createAgent('sess-stale-warm'), 1, '分析华南区域本周转运时效下降的原因')
    const staleAt = ageCache(home, SCENE, 10 * 60 * 1000)

    // ② 配置已变更：服务端给出新版本的 Profile（spec_version 与模板正文都变了）。
    stub.profiles.set(
      SCENE,
      profileFor(SCENE, {
        spec_version: '1.1.0',
        spec_hash: 'sha256:timeliness-v11',
        turn_template: {
          section: 'task_context',
          content: '本次任务为业务人员提出的时效分析请求（口径已更新到 1.1.0）。'
        }
      })
    )

    // ③ 超期后重新挂载：必须回源（带旧 ETag 做条件请求），不能直接吃缓存。
    stub.requests.length = 0
    const refreshed = await mount({ cepHome: home, cepBaseUrl: stub.baseUrl })
    const profileRequests = stub.requests.filter(
      (item) => item.method === 'GET' && item.url !== undefined && item.url.startsWith('/v1/profiles/')
    )
    assert.equal(profileRequests.length, 1, '超期后必须回源一次，不得静默沿用缓存')
    assert.equal(
      profileRequests[0].headers['if-none-match'],
      '"sha256:' + SCENE + '"',
      '回源必须是条件请求，带上一次的 ETag'
    )

    // ④ 服务端给出新产物时必须采纳：注入的模板正文来自 1.1.0。
    const turn = await runTurn(refreshed.preStep, createAgent('sess-stale-refresh'), 1, '分析华南区域本周转运时效下降的原因')
    assert.ok(turn.text.includes('口径已更新到 1.1.0'), '必须采纳刷新后的模板，实际：' + turn.text)

    // ⑤ 刷新结果必须覆盖本地缓存，否则下次冷启动又回到旧口径。
    const cached = JSON.parse(readFileSync(join(home, 'profiles', SCENE + '.json'), 'utf8'))
    assert.equal(cached.profile.spec_version, '1.1.0', '刷新后的产物必须落回缓存')
    assert.notEqual(cached.fetchedAt, staleAt, '缓存时刻必须被刷新，否则永远判定超期')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('AT-006 profile_stale：CEP 不可达且缓存超期时必须显式告警，不得静默沿用', async () => {
  await startStub()
  const home = mkdtempSync(join(tmpdir(), 'cep-stale-offline-'))
  try {
    // ① 预热到磁盘，并把缓存时刻改到 10 分钟前（ttl_seconds=300，必然超期）。
    const warm = await mount({ cepHome: home, cepBaseUrl: stub.baseUrl })
    await runTurn(warm.preStep, createAgent('sess-stale-offline-warm'), 1, '分析华南区域本周转运时效下降的原因')
    ageCache(home, SCENE, 10 * 60 * 1000)

    // ② CEP 不可达：这时无法刷新，唯一正确的处置是「沿用但说清楚」。
    await stopStub()
    const captured = captureStderr()
    let stderrText = ''
    try {
      await mount({ cepHome: home, cepBaseUrl: DEAD_BASE_URL })
    } finally {
      stderrText = captured.stop()
    }
    assert.ok(
      stderrText.includes('已超出 Profile 声明的有效期'),
      '超期必须显式说出来，静默沿用等于拿过期口径冒充当前口径，实际：' + stderrText
    )
    assert.ok(stderrText.includes('300'), '告警必须给出 ttl 的具体秒数')
    assert.ok(stderrText.includes('口径很可能已过期'), '必须点明后果，而不是只报一个时间差')
    assert.ok(stderrText.includes('来源=offline_cache'), '装配结论必须标明来源是离线缓存')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// -- TTL 巡检：过期口径不得静默生效 ---------------------------------------

/**
 * 造一份「缓存时刻已超出 TTL」的缓存文件。
 *
 * 直接改磁盘上的缓存时刻而不是改 Profile 里的 ttl_seconds：要验证的是
 * 「真实时间流逝导致过期」，改 ttl 只是换了个数字，测不出年龄计算对不对。
 * @param {string} cepHome 隔离 home。
 * @param {string} scene 场景名。
 * @param {number} ageMs 缓存年龄（毫秒）。
 */
function ageCacheTo(cepHome, scene, ageMs) {
  const path = join(cepHome, 'profiles', scene + '.json')
  const cached = JSON.parse(readFileSync(path, 'utf8'))
  cached.fetchedAt = new Date(Date.now() - ageMs).toISOString()
  delete cached.fetched_at
  writeFileSync(path, JSON.stringify(cached, null, 2), 'utf8')
}

test('AT-006c：场景切换读到的缓存已过期时，必须显著告警而不是静默使用', async () => {
  // 缺陷现场：切换路径只读本地缓存（零网络），拿到即用，不判 TTL。
  // 后果是「过期口径静默生效」——页面照常出结论，只是结论建立在过期定义上。
  // 前一条用例会停掉桩服务，这里显式拉起（startStub 幂等）。
  await startStub()
  const cepHome = mkdtempSync(join(tmpdir(), 'cep-stale-switch-'))
  try {
    // 挂载用的 Profile 必须同时带本场景与客诉场景的意图规则：
    // 本地解析器只认得挂载 Profile 里的 rules，若只给本场景规则，
    // 「客诉」永远零命中、走不到切换分支，这条用例就成了恒真。
    // 真实部署里 Profile 的 intent_rules 由服务端编译时把全部已发布规则带下来。
    stub.profiles.set(
      SCENE,
      profileFor(SCENE, {
        intent_rules: [
          {
            rule_id: 'rule_timeliness',
            keywords: ['时效', '转运', '延误', '滞留'],
            entities: ['华南区域', '干线'],
            score: 0.95,
            profile: SCENE
          },
          {
            rule_id: 'rule_complaint',
            keywords: ['客诉', '投诉', '工单'],
            entities: [],
            score: 0.9,
            profile: 'complaint-analysis'
          }
        ]
      })
    )
    const { preStep } = await mount({ cepBaseUrl: stub.baseUrl, cepHome })
    const agent = createAgent('session-stale-switch')

    // 第一轮：正常场景。
    await runTurn(preStep, agent, 1, '分析华南区域转运时效下降的原因')

    // 预置另一个场景的缓存，并把它改成早已过期（ttl 是 300 秒，这里给 2 小时）。
    stub.profiles.set(
      'complaint-analysis',
      profileFor('complaint-analysis', {
      // 必须给一条能命中「客诉」的规则：否则本地解析零命中会沿用上一轮场景，
      // 走不到切换分支，这条用例就成了恒真——测不到任何东西。
      intent_rules: [
        {
          rule_id: 'rule_complaint',
          keywords: ['客诉', '投诉', '工单'],
          entities: [],
          score: 0.9,
          profile: 'complaint-analysis'
        }
      ]
      })
    )
    const profileClient = await import('../src/profile.js')
    const client = profileClient.createProfileClient({
      cepBaseUrl: stub.baseUrl,
      principal: 'sub:u-cep-runtime@sf',
      scopes: [],
      cepHome
    })
    await client.fetchProfile('complaint-analysis')
    ageCacheTo(cepHome, 'complaint-analysis', 2 * 60 * 60 * 1000)

    const captured = captureStderr()
    let turnText = ''
    let stderrText = ''
    try {
      // 第二轮：切到客诉场景。切换路径不得发网络请求，因此只能读那份过期缓存。
      const result = await runTurn(preStep, agent, 2, '帮我看一下客诉投诉工单积压的原因')
      turnText = result.text
    } finally {
      stderrText = captured.stop()
    }

    // 断言一：stderr 必须明确说「已过期」，且带上 TTL 秒数与场景名。
    assert.match(stderrText, /已过期/)
    assert.match(stderrText, /complaint-analysis/)
    assert.match(stderrText, /300/)

    // 断言二：过期事实必须同时进模型视野，不能只写日志。
    // 运维看日志、模型看上下文；只告警运维等于让模型继续输出确定结论。
    assert.match(turnText, /口径提醒/)
    assert.match(turnText, /口径待确认/)
  } finally {
    rmSync(cepHome, { recursive: true, force: true })
  }
})

test('AT-006d：缓存未过期时不得误报告警', async () => {
  // 反向探针：如果实现把「有缓存」一律当过期，上面那条照样能过。
  // 这条锁住误报——误报会让真告警贬值，运维很快就不看了。
  await startStub()
  const cepHome = mkdtempSync(join(tmpdir(), 'cep-fresh-switch-'))
  try {
    stub.profiles.set(SCENE, profileFor(SCENE))
    const { preStep } = await mount({ cepBaseUrl: stub.baseUrl, cepHome })
    const agent = createAgent('session-fresh-switch')

    await runTurn(preStep, agent, 1, '分析华南区域转运时效下降的原因')

    stub.profiles.set(
      'complaint-analysis',
      profileFor('complaint-analysis', {
      // 必须给一条能命中「客诉」的规则：否则本地解析零命中会沿用上一轮场景，
      // 走不到切换分支，这条用例就成了恒真——测不到任何东西。
      intent_rules: [
        {
          rule_id: 'rule_complaint',
          keywords: ['客诉', '投诉', '工单'],
          entities: [],
          score: 0.9,
          profile: 'complaint-analysis'
        }
      ]
      })
    )
    const profileClient = await import('../src/profile.js')
    const client = profileClient.createProfileClient({
      cepBaseUrl: stub.baseUrl,
      principal: 'sub:u-cep-runtime@sf',
      scopes: [],
      cepHome
    })
    await client.fetchProfile('complaint-analysis')
    // 刚取回的缓存，年龄约 0，远小于 ttl=300 秒。

    const captured = captureStderr()
    let turnText = ''
    let stderrText = ''
    try {
      const result = await runTurn(preStep, agent, 2, '帮我看一下客诉投诉工单积压的原因')
      turnText = result.text
    } finally {
      stderrText = captured.stop()
    }

    assert.doesNotMatch(stderrText, /已过期/)
    assert.doesNotMatch(turnText, /口径待确认/)
  } finally {
    rmSync(cepHome, { recursive: true, force: true })
  }
})

test('stalenessOf 的三种状态：过期、新鲜、无法判定', async () => {
  // 三种状态必须可区分。把「无法判定」当成新鲜是乐观假设，
  // 当成过期是误报；两者都不该被静默合并进另一侧。
  const { createProfileClient } = await import('../src/profile.js')
  const client = createProfileClient({
    cepBaseUrl: 'http://127.0.0.1:1',
    principal: 'sub:x@sf',
    scopes: [],
    cepHome: mkdtempSync(join(tmpdir(), 'cep-stale-unit-'))
  })
  const base = { profile: { ttl_seconds: 300 } }

  const expired = client.stalenessOf(
    { ...base, fetchedAt: new Date(Date.now() - 600_000).toISOString() }
  )
  assert.equal(expired.expired, true)
  assert.equal(expired.unknown, false)
  assert.ok(expired.ageMs >= 600_000)

  const fresh = client.stalenessOf({ ...base, fetchedAt: new Date().toISOString() })
  assert.equal(fresh.expired, false)
  assert.equal(fresh.unknown, false)

  const unknown = client.stalenessOf({ ...base, fetchedAt: null })
  assert.equal(unknown.expired, false)
  assert.equal(unknown.unknown, true)

  // ttl 缺省或非正数时无从谈过期，不能报过期。
  const noTtl = client.stalenessOf({
    profile: { ttl_seconds: 0 },
    fetchedAt: new Date(Date.now() - 600_000).toISOString()
  })
  assert.equal(noTtl.expired, false)
})
