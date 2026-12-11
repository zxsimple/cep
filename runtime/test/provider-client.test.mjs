/**
 * Provider 直连取数与能力凭证的验收测试（R6 与 R8）。
 *
 * 【要锁住的两条链路】
 *   1. 取数不再经 /v1/tools/invoke（CEP 代理），而是直连
 *      POST /v1/providers/{provider_id}/read，并带 Authorization: Bearer 凭证。
 *      这条断言同时锁住三件事：路径对了、凭证带了、请求体只含 purpose /
 *      constraints / task（不夹带场景解析与组装信息，否则就还是耦合）。
 *   2. 凭证在过期前 60 秒主动刷新；刷新失败时，旧凭证只要还没真过期就继续用，
 *      真过期了才抛错，并把排查方向写清楚（CEP 可达性 与 scope 授权是两类问题）。
 *
 * 【为什么 provider_id 要有回退链】
 * Profile.tools[] 只给 name、kind、description、constraints、authz，没有
 * provider_id。因此按「配置覆盖 → 工具名映射 → scope 前缀」三级推导；三级都
 * 推不出来时抛错而不是猜——取错 Provider 会拿到别的业务域的片段，比取不到更危险。
 *
 * 运行：node --test test/provider-client.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, test } from 'node:test'

import { CapabilityTokenError, createCapabilityClient } from '../src/capability.js'
import { createCepClient } from '../src/cep-client.js'
// provider-client 已拆掉：mcp / cli 分派下沉到 SDK 执行器，剩下的
// 「经 CEP 直读 + Provider 推导」留在 provider.js，断言保持不变。
import { providerIdFor, createProviderClient } from '../src/provider.js'

/** 桩服务状态。 */
const stub = { server: null, baseUrl: null, requests: [], tokenStatus: 200 }

/** 模拟时间：默认固定在某时刻，用例可推进。 */
const clockState = { now: Date.parse('2026-12-08T14:00:00+08:00') }

/**
 * 造一张凭证的过期时刻文本（UTC，与服务端一致）。
 * @param {number} epochMs 毫秒。
 * @returns {string} ISO 8601。
 */
function isoUtc(epochMs) {
  return new Date(epochMs).toISOString().replace('.000Z', '+00:00')
}

/**
 * 起桩服务：三个端点，全部记录。
 * @returns {Promise<void>} 监听完成。
 */
async function startStub() {
  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      stub.requests.push({ method: req.method, url: req.url, headers: req.headers, body })

      if (req.url === '/v1/capability-tokens') {
        if (stub.tokenStatus !== 200) {
          res.writeHead(stub.tokenStatus, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'AUTH_INVALID',
                message: '主体不可用',
                retryable: true,
                allow_continue: false,
                details: {}
              }
            })
          )
          return
        }
        const parsed = JSON.parse(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            token: 'tok-' + String(parsed.scopes.join('+')),
            expires_at: isoUtc(clockState.now + 900 * 1000),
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
              { fragment_id: 'f1', source_uri: 'metric://sf/timeliness/transfer@v2.3', content: '转运时效口径 v2.3' }
            ],
            filtered_out: 0,
            latency_ms: 3,
            warnings: []
          })
        )
        return
      }

      if (req.url === '/v1/tools/invoke') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            provider_id: 'proxy',
            purpose: JSON.parse(body).purpose,
            fragments: [{ source_uri: 'kb://proxy', content: '代理通道片段' }],
            filtered_out: 0,
            latency_ms: 9,
            warnings: []
          })
        )
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: '无路由' } }))
    })
  })
  await new Promise((resolve) => stub.server.listen(0, '127.0.0.1', resolve))
  stub.baseUrl = 'http://127.0.0.1:' + String(stub.server.address().port)
}

/** 关掉桩服务（模拟 CEP 不可达）。 */
async function stopStub() {
  if (stub.server === null) return
  await new Promise((resolve) => stub.server.close(resolve))
  stub.server = null
}

/**
 * 造一个记录型 logger。
 * @returns {object} logger 与告警容器。
 */
function createLogger() {
  const warns = []
  return { warns, logger: { info: () => {}, warn: (text) => warns.push(String(text)) } }
}

/**
 * 造一套「凭证 + Provider」客户端。
 * @param {object} [extra] 覆盖参数。
 * @returns {object} provider、capability、日志容器。
 */
function clientsFor(extra) {
  const captured = createLogger()
  const options = extra === undefined ? {} : extra
  const capability = createCapabilityClient({
    cepBaseUrl: options.baseUrl === undefined ? stub.baseUrl : options.baseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc', 'ontology:read:logistics'],
    clock: () => clockState.now,
    logger: captured.logger,
    timeoutMs: 3000
  })
  const provider = createProviderClient({
    cepBaseUrl: options.baseUrl === undefined ? stub.baseUrl : options.baseUrl,
    capability: options.capability === undefined ? capability : options.capability,
    scopes: ['metric:read:sc'],
    providerByTool: options.providerByTool,
    toolProxy: options.toolProxy === true,
    cepClient:
      options.toolProxy === true
        ? createCepClient({
            baseUrl: options.baseUrl === undefined ? stub.baseUrl : options.baseUrl,
            principal: 'sub:u-cep-runtime@sf',
            scopes: ['metric:read:sc'],
            timeoutMs: 3000
          })
        : null,
    logger: captured.logger
  })
  return { provider, capability, ...captured }
}

before(startStub)

after(async () => {
  await stopStub()
})

test('工具调用直连 providers/{id}/read，且带 Bearer 凭证与固化口径', async () => {
  stub.requests.length = 0
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  stub.tokenStatus = 200
  const { provider } = clientsFor()

  const result = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    constraints: { require_source_uri: true, measure: '转运时效', definition_version: 'v2.3' },
    task: '最近华南区域转运时效为什么下降？',
    scene: 'timeliness-analysis',
    scope: 'metric:read:sc'
  })

  const readRequests = stub.requests.filter((item) => item.url.startsWith('/v1/providers/'))
  assert.equal(readRequests.length, 1, '必须恰好一次直读取数')
  assert.equal(readRequests[0].url, '/v1/providers/metric_platform/read', '路径必须是直读端点')
  assert.equal(
    readRequests[0].headers.authorization,
    'Bearer tok-metric:read:sc',
    '必须带 Bearer 凭证，且凭证按该工具的 scope 签发'
  )

  // 签发凭证那一次必须带身份头：签发是提权动作，服务端只认请求头身份，
  // 少了它直接 401 AUTH_INVALID（真实联调踩过，这里锁死）。
  const tokenRequests = stub.requests.filter((item) => item.url === '/v1/capability-tokens')
  assert.equal(tokenRequests.length, 1, '取数前必须签发一次凭证')
  assert.equal(tokenRequests[0].headers['x-cep-principal'], 'sub:u-cep-runtime@sf')
  assert.ok(
    String(tokenRequests[0].headers['x-cep-scopes']).includes('metric:read:sc'),
    '签发请求必须带调用方自身的 scope，服务端据此判断有没有提权'
  )

  const sent = JSON.parse(readRequests[0].body)
  assert.deepEqual(Object.keys(sent).sort(), ['constraints', 'purpose', 'task'], '请求体只允许三个键：夹带场景信息就还是耦合')
  assert.equal(sent.purpose, 'metric_definitions')
  assert.equal(sent.task, '最近华南区域转运时效为什么下降？')
  assert.equal(sent.constraints.definition_version, 'v2.3', '口径版本必须原样下发')

  assert.equal(result.channel, 'direct')
  assert.equal(result.providerId, 'metric_platform')
  assert.ok(result.fragments[0].source_uri.includes('metric://'), '片段必须带来源')
  assert.equal(
    stub.requests.filter((item) => item.url === '/v1/tools/invoke').length,
    0,
    '不得再走旧的代理通道'
  )
})

test('provider_id 按工具名映射，未登记的工具名回落到 authz.scope 前缀', () => {
  assert.equal(providerIdFor({ toolName: 'query_metric', purpose: 'metric_definitions' }), 'metric_platform')
  assert.equal(providerIdFor({ toolName: 'query_ontology', purpose: 'business_semantics' }), 'ontology')
  assert.equal(providerIdFor({ toolName: 'search_kb', purpose: 'historical_cases_and_sop' }), 'rag')
  // 工具名不在映射表里时靠 scope 前缀推导。
  assert.equal(providerIdFor({ toolName: 'query_dimension', purpose: 'unknown_purpose', scope: 'ontology:read:x' }), 'ontology')
  // 配置显式覆盖优先于一切。
  assert.equal(
    providerIdFor({
      toolName: 'query_metric',
      purpose: 'metric_definitions',
      overrides: { query_metric: 'metric_platform_shadow' }
    }),
    'metric_platform_shadow'
  )
})

test('三级回退都推不出 Provider 时抛 TypeError，不猜一个', () => {
  assert.throws(
    () => providerIdFor({ toolName: 'unknown_tool', purpose: 'unknown_purpose', scope: 'weird:read' }),
    (error) => {
      assert.equal(error.name, 'TypeError')
      assert.ok(error.message.includes('providerByTool'), '错误信息必须给出可执行方向')
      return true
    }
  )
})

test('凭证在过期前 60 秒自动刷新', async () => {
  stub.requests.length = 0
  stub.tokenStatus = 200
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  const { capability } = clientsFor()

  const first = await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')
  assert.equal(first.reused, false, '第一次必须真签发')
  const issued = stub.requests.filter((item) => item.url === '/v1/capability-tokens').length
  assert.equal(issued, 1)

  // 距离过期还有 10 分钟：命中缓存，不发请求。
  clockState.now += 300 * 1000
  const cached = await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')
  assert.equal(cached.reused, true)
  assert.equal(cached.token, first.token)
  assert.equal(stub.requests.filter((item) => item.url === '/v1/capability-tokens').length, 1, '未到期不得换票')

  // 距离过期只剩 30 秒（小于 60 秒的刷新窗口）：必须主动换票。
  clockState.now += 570 * 1000
  const refreshed = await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')
  assert.equal(refreshed.reused, false, '进入刷新窗口必须换票')
  assert.equal(stub.requests.filter((item) => item.url === '/v1/capability-tokens').length, 2)
})

test('刷新失败但旧凭证未过期时沿用旧凭证并告警', async () => {
  stub.requests.length = 0
  stub.tokenStatus = 200
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  const { capability, warns } = clientsFor()

  const first = await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')
  assert.equal(first.degraded, false)

  // 进入刷新窗口，同时让签发端点失败（CEP 抖动）。
  clockState.now += 880 * 1000
  stub.tokenStatus = 500
  try {
    const degraded = await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')
    assert.equal(degraded.degraded, true, '必须标记为降级，让调用方知道这张票是旧的')
    assert.equal(degraded.token, first.token, '仍用旧凭证')
    assert.ok(warns.some((text) => text.includes('沿用仍有效的旧凭证')), '必须留告警')
  } finally {
    stub.tokenStatus = 200
  }
})

test('旧凭证也过期时抛 CapabilityTokenError 并提示检查可达性与授权', async () => {
  stub.requests.length = 0
  stub.tokenStatus = 200
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  const { capability } = clientsFor()

  await capability.ensureToken(['metric:read:sc'], 'timeliness-analysis')

  // 时间推到凭证真正过期之后，并让签发端点失败。
  clockState.now += 1000 * 1000
  stub.tokenStatus = 500
  try {
    await assert.rejects(
      () => capability.ensureToken(['metric:read:sc'], 'timeliness-analysis'),
      (error) => {
        assert.equal(error.name, 'CapabilityTokenError')
        assert.ok(error.message.includes('CEP 服务是否可达'), '必须提示可达性')
        assert.ok(error.message.includes('scope'), '必须提示授权范围')
        return true
      }
    )
  } finally {
    stub.tokenStatus = 200
  }
})

test('cepToolProxy 开启时回落到 deprecated 的 /v1/tools/invoke 并告警', async () => {
  stub.requests.length = 0
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  const { provider, warns } = clientsFor({ toolProxy: true })

  assert.equal(provider.mode, 'proxy')
  assert.ok(
    warns.some((text) => text.includes('deprecated')),
    '开启回落通道必须留下 deprecated 告警，避免有人以为解耦已生效'
  )

  const result = await provider.read({
    toolName: 'query_metric',
    purpose: 'metric_definitions',
    constraints: { measure: '转运时效' },
    task: '华南时效下降',
    scene: 'timeliness-analysis',
    scope: 'metric:read:sc'
  })

  assert.equal(result.channel, 'proxy')
  assert.equal(stub.requests.filter((item) => item.url === '/v1/tools/invoke').length, 1)
  assert.equal(stub.requests.filter((item) => item.url.startsWith('/v1/providers/')).length, 0)
})

test('任务原文为空时拒绝取数（Provider 依赖它判断相关性）', async () => {
  const { provider } = clientsFor()
  await assert.rejects(
    () =>
      provider.read({
        toolName: 'query_metric',
        purpose: 'metric_definitions',
        constraints: {},
        task: '   ',
        scene: 'timeliness-analysis'
      }),
    (error) => {
      assert.equal(error.name, 'TypeError')
      assert.ok(error.message.includes('任务原文'))
      return true
    }
  )
})

test('CapabilityTokenError 不在错误体之外泄露凭证内容', async () => {
  stub.requests.length = 0
  clockState.now = Date.parse('2026-12-08T14:00:00+08:00')
  stub.tokenStatus = 403
  try {
    const { capability } = clientsFor()
    await assert.rejects(
      () => capability.ensureToken(['metric:read:sc'], 'timeliness-analysis'),
      (error) => {
        assert.ok(error instanceof CapabilityTokenError)
        assert.ok(!error.message.includes('tok-'), '错误信息不得包含凭证本身')
        return true
      }
    )
  } finally {
    stub.tokenStatus = 200
  }
})
