/**
 * cep-client 的行为测试（node:test，假 fetch，不依赖真实 CEP 服务）。
 *
 * 假 fetch 只实现客户端真正用到的方法（ok / status / text），因此这些用例同时
 * 固定了客户端对 Response 的最小依赖面：若将来有人改用 response.json()，这里会
 * 立刻失败。
 *
 * 约定：注释使用中文（全角标点），标识符使用英文。本文件不使用反引号与模板字符串。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { CepApiError, CepUnavailableError, createCepClient } from '../src/cep-client.js'

/**
 * 构造一个最小 Response 替身。
 *
 * 参数:
 *   status: HTTP 状态码。
 *   body: 字符串原样作为响应体；其它值按 JSON 序列化（用来验证解析路径）。
 */
function fakeResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text
  }
}

/** 记录每次调用的 URL 与 init，并按 responseFactory 返回预置响应。 */
function recordingFetch(responseFactory) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return responseFactory(url, init, calls.length)
  }
  return { calls, fetchImpl }
}

/** 断言 promise 被 rejects，并返回捕获到的异常（assert.rejects 只返回 undefined）。 */
async function expectRejects(promise, Expected) {
  try {
    await promise
  } catch (error) {
    assert.ok(
      error instanceof Expected,
      '期望 ' + Expected.name + '，实际 ' + String(error && error.name) + '：' + String(error && error.message)
    )
    return error
  }
  assert.fail('期望请求失败，但调用成功了')
}

/** 取最后一次调用的 JSON 请求体。 */
function lastJsonBody(calls, index) {
  return JSON.parse(calls[index].init.body)
}

const HEALTH_OK = { status: 'ok', specs_loaded: 3, profiles: ['gmv_analysis'], providers: ['metric_platform'] }

// -- 请求头 -------------------------------------------------------------

test('healthz 带上 principal 与逗号分隔的 scopes，GET 不带请求体', async () => {
  const { calls, fetchImpl } = recordingFetch(() => fakeResponse(200, HEALTH_OK))
  const client = createCepClient({
    baseUrl: 'http://cep.test',
    principal: 'sub:u-chenxf@sf',
    scopes: ['context:read', 'tools:invoke'],
    fetchImpl
  })

  const health = await client.healthz()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://cep.test/healthz')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers['X-CEP-Principal'], 'sub:u-chenxf@sf')
  assert.equal(calls[0].init.headers['X-CEP-Scopes'], 'context:read,tools:invoke')
  assert.equal(calls[0].init.body, undefined)
  assert.equal(calls[0].init.headers['content-type'], undefined)
  assert.deepEqual(health, {
    status: 'ok',
    specsLoaded: 3,
    profiles: ['gmv_analysis'],
    providers: ['metric_platform']
  })
})

test('principal 为空串或纯空白时不发 X-CEP-Principal，scopes 为空时不发 X-CEP-Scopes', async () => {
  for (const principal of ['', '   ', undefined, null]) {
    const { calls, fetchImpl } = recordingFetch(() => fakeResponse(200, HEALTH_OK))
    const client = createCepClient({ baseUrl: 'http://cep.test', principal, scopes: [], fetchImpl })

    await client.healthz()

    assert.equal(
      Object.hasOwn(calls[0].init.headers, 'X-CEP-Principal'),
      false,
      'principal=' + JSON.stringify(principal) + ' 时不应发主体请求头'
    )
    assert.equal(Object.hasOwn(calls[0].init.headers, 'X-CEP-Scopes'), false)
  }
})

test('POST 请求带 content-type 与 JSON 请求体', async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      bundle: {},
      resolution: {},
      decision: {},
      manifest_id: 'manifest_01',
      bundle_id: 'bundle_01'
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  await client.resolveContext({ agentId: 'agent-1', task: '为什么 GMV 下降', sessionId: 'sess-1' })

  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.equal(typeof calls[0].init.body, 'string')
})

// -- baseUrl ------------------------------------------------------------

test('baseUrl 的尾斜杠被去掉，不会拼出双斜杠路径', async () => {
  const { calls, fetchImpl } = recordingFetch(() => fakeResponse(200, HEALTH_OK))
  const client = createCepClient({ baseUrl: 'http://cep.test///', fetchImpl })

  await client.healthz()

  assert.equal(calls[0].url, 'http://cep.test/healthz')
})

test('baseUrl 缺失或为空时抛 TypeError', () => {
  assert.throws(() => createCepClient({}), TypeError)
  assert.throws(() => createCepClient({ baseUrl: '   ' }), TypeError)
})

// -- resolveContext 键映射 ----------------------------------------------

test('resolveContext 把 camelCase 入参映射成 snake_case 请求体', async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      bundle: { context: { stable: [] } },
      resolution: { resolved_profile: 'gmv_analysis' },
      decision: { route: 'deterministic' },
      manifest_id: 'manifest_01',
      bundle_id: 'bundle_01'
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  await client.resolveContext({
    agentId: 'agent-1',
    task: '为什么 GMV 下降',
    sessionId: 'sess-1',
    sceneHint: 'gmv_analysis',
    defaultProfile: 'default_profile'
  })

  assert.deepEqual(lastJsonBody(calls, 0), {
    agent_id: 'agent-1',
    task: '为什么 GMV 下降',
    session_id: 'sess-1',
    scene_hint: 'gmv_analysis',
    default_profile: 'default_profile'
  })
})

test('resolveContext 的可选键为 undefined 时不出现该键', async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    fakeResponse(200, { bundle: {}, resolution: {}, decision: {}, manifest_id: 'm', bundle_id: 'b' })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  await client.resolveContext({ agentId: 'agent-1', task: 't', sessionId: 's' })

  const body = lastJsonBody(calls, 0)
  assert.equal(Object.hasOwn(body, 'scene_hint'), false)
  assert.equal(Object.hasOwn(body, 'default_profile'), false)
})

test('manifest_id 与 bundle_id 映射为 manifestId 与 bundleId，嵌套对象原样透传', async () => {
  const bundle = {
    manifest_id: 'nested-manifest',
    context: { stable: [{ section: 'spec', content: '...', source: 'config/specs' }] }
  }
  const { fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      bundle,
      resolution: { resolved_profile: 'gmv_analysis' },
      decision: { route: 'deterministic' },
      manifest_id: 'manifest_01',
      bundle_id: 'bundle_01'
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const result = await client.resolveContext({ agentId: 'a', task: 't', sessionId: 's' })

  assert.equal(result.manifestId, 'manifest_01')
  assert.equal(result.bundleId, 'bundle_01')
  // 嵌套层不改名：bundle 里仍是 CEP 的原始字段名，审计才能对得上。
  assert.equal(result.bundle.manifest_id, 'nested-manifest')
  assert.equal(Object.hasOwn(result.bundle, 'manifestId'), false)
  assert.deepEqual(result.bundle.context.stable, [{ section: 'spec', content: '...', source: 'config/specs' }])
})

// -- 错误映射 -----------------------------------------------------------

test('标准错误体的六个字段原样照搬到 CepApiError', async () => {
  const { fetchImpl } = recordingFetch(() =>
    fakeResponse(409, {
      error: {
        code: 'SCENE_AMBIGUOUS',
        message: '任务命中多个并列的场景候选，需用户澄清后重试',
        retryable: false,
        allow_continue: false,
        details: { candidates: ['gmv_analysis', 'churn_analysis'] },
        request_id: 'req-01'
      }
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(
    client.resolveContext({ agentId: 'a', task: 't', sessionId: 's' }),
    CepApiError
  )

  assert.equal(error.code, 'SCENE_AMBIGUOUS')
  assert.equal(error.message, '任务命中多个并列的场景候选，需用户澄清后重试')
  assert.equal(error.status, 409)
  assert.equal(error.retryable, false)
  assert.equal(error.allowContinue, false)
  assert.deepEqual(error.details, { candidates: ['gmv_analysis', 'churn_analysis'] })
  assert.equal(error.requestId, 'req-01')
  assert.equal(error.suggestedAction, 'clarify_scene')
})

test('错误体的 retryable 与 allow_continue 各自独立照搬', async () => {
  const { fetchImpl } = recordingFetch(() =>
    fakeResponse(504, {
      error: {
        code: 'PROVIDER_TIMEOUT',
        message: 'Provider 超时',
        retryable: true,
        allow_continue: true,
        details: {},
        request_id: null
      }
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(client.invokeTool({ task: 't', purpose: 'p' }), CepApiError)

  assert.equal(error.retryable, true)
  assert.equal(error.allowContinue, true)
  assert.equal(error.requestId, null)
  assert.equal(error.suggestedAction, 'retry_later')
})

test('四个关键错误码给出各自的处置动作', async () => {
  const cases = [
    { code: 'SCENE_AMBIGUOUS', status: 409, action: 'clarify_scene' },
    { code: 'SCENE_UNRESOLVED', status: 422, action: 'clarify_scene' },
    { code: 'SPEC_VERSION_INVALID', status: 500, action: 'fix_config' },
    { code: 'AUTH_INVALID', status: 401, action: 'reauthenticate' }
  ]

  for (const item of cases) {
    const { fetchImpl } = recordingFetch(() =>
      fakeResponse(item.status, {
        error: {
          code: item.code,
          message: 'x',
          retryable: false,
          allow_continue: false,
          details: {},
          request_id: null
        }
      })
    )
    const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })
    const error = await expectRejects(client.healthz(), CepApiError)
    assert.equal(error.suggestedAction, item.action, item.code + ' 的处置动作应为 ' + item.action)
  }
})

test('十二个统一错误码全部登记处置动作，其余归 unknown', () => {
  const expected = {
    AUTH_INVALID: 'reauthenticate',
    PERMISSION_DENIED: 'request_permission',
    SCENE_AMBIGUOUS: 'clarify_scene',
    SCENE_UNRESOLVED: 'clarify_scene',
    SPEC_VERSION_INVALID: 'fix_config',
    CRITICAL_CONTEXT_MISSING: 'supply_source',
    METRIC_DEFINITION_CONFLICT: 'await_ruling',
    PROVIDER_TIMEOUT: 'retry_later',
    PROVIDER_UNAVAILABLE: 'retry_later',
    BUDGET_EXCEEDED: 'adjust_budget',
    RUNTIME_CONTRACT_MISMATCH: 'fix_runtime',
    UPSTREAM_CONTENT_TAINTED: 'sanitize_source'
  }

  assert.equal(Object.keys(expected).length, 12)
  for (const code of Object.keys(expected)) {
    assert.equal(new CepApiError({ code }).suggestedAction, expected[code], code)
  }

  assert.equal(new CepApiError({ code: 'INTERNAL_ERROR' }).suggestedAction, 'unknown')
  // 原型链上的名字不应被当成已登记错误码。
  assert.equal(new CepApiError({ code: 'toString' }).suggestedAction, 'unknown')
  assert.equal(new CepApiError({ code: 'constructor' }).suggestedAction, 'unknown')
})

test('非 2xx 且错误体无法解析时归为 UNPARSEABLE_ERROR，消息带状态码与前 200 字符', async () => {
  const html = '<html>' + 'x'.repeat(300) + '</html>'
  const { fetchImpl } = recordingFetch(() => fakeResponse(502, html))
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(client.healthz(), CepApiError)

  assert.equal(error.code, 'UNPARSEABLE_ERROR')
  assert.equal(error.status, 502)
  assert.equal(error.suggestedAction, 'unknown')
  assert.ok(error.message.includes('502'), '消息应带状态码')
  assert.ok(error.message.includes(html.slice(0, 200)), '消息应带响应体前 200 字符')
  assert.ok(!error.message.includes(html.slice(0, 201)), '不应超过 200 字符')
})

test('错误体有 error 但没有 code 时同样归为 UNPARSEABLE_ERROR', async () => {
  const { fetchImpl } = recordingFetch(() => fakeResponse(500, { error: { message: '没有错误码' } }))
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(client.resolveContext({ agentId: 'a', task: 't', sessionId: 's' }), CepApiError)

  assert.equal(error.code, 'UNPARSEABLE_ERROR')
  assert.equal(error.status, 500)
})

test('成功状态码但响应体不是 JSON 对象时归为 UNPARSEABLE_ERROR', async () => {
  const { fetchImpl } = recordingFetch(() => fakeResponse(200, 'not-json'))
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(client.healthz(), CepApiError)

  assert.equal(error.code, 'UNPARSEABLE_ERROR')
  assert.equal(error.status, 200)
})

// -- 不可达 -------------------------------------------------------------

test('fetch 抛错映射为 CepUnavailableError 并保留 cause', async () => {
  const cause = new Error('connect ECONNREFUSED 127.0.0.1:8080')
  const { fetchImpl } = recordingFetch(() => {
    throw cause
  })
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const error = await expectRejects(client.healthz(), CepUnavailableError)

  assert.equal(error.cause, cause)
  assert.equal(error.reason, 'network')
  assert.equal(error.url, 'http://cep.test/healthz')
  // 不可达与业务错误是两个互斥的类型：调用方靠这个区分决定降级还是上抛。
  assert.equal(error instanceof CepApiError, false)
})

test('超时映射为 CepUnavailableError 且 reason 为 timeout', async () => {
  const client = createCepClient({
    baseUrl: 'http://cep.test',
    timeoutMs: 20,
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
  })

  const error = await expectRejects(client.healthz(), CepUnavailableError)

  assert.equal(error.reason, 'timeout')
  assert.equal(error.cause.name, 'TimeoutError')
  assert.equal(error instanceof CepApiError, false)
})

// -- invokeTool ---------------------------------------------------------

test('invokeTool 的 onDate 为 undefined 时请求体不出现 on_date 键', async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      provider_id: 'metric_platform',
      purpose: 'metric_definitions',
      fragments: [],
      filtered_out: 0,
      latency_ms: 3,
      warnings: []
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  await client.invokeTool({ task: '为什么 GMV 下降', purpose: 'metric_definitions' })

  const body = lastJsonBody(calls, 0)
  assert.equal(Object.hasOwn(body, 'on_date'), false)
  assert.deepEqual(body, { task: '为什么 GMV 下降', purpose: 'metric_definitions' })
})

test('invokeTool 的 onDate 有值时映射为 on_date', async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      provider_id: 'metric_platform',
      purpose: 'metric_definitions',
      fragments: [],
      filtered_out: 0,
      latency_ms: 3,
      warnings: []
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  await client.invokeTool({
    task: 't',
    purpose: 'metric_definitions',
    constraints: { measure: 'gmv' },
    onDate: '2026-12-07'
  })

  assert.deepEqual(lastJsonBody(calls, 0), {
    task: 't',
    purpose: 'metric_definitions',
    constraints: { measure: 'gmv' },
    on_date: '2026-12-07'
  })
})

test('invokeTool 把响应顶层键映射为 camelCase，片段原样透传', async () => {
  const fragments = [
    {
      source_uri: 'metric://gmv',
      version: '1.2.0',
      valid_from: '2026-01-01',
      taint: 'clean',
      content: 'GMV 口径说明'
    }
  ]
  const { fetchImpl } = recordingFetch(() =>
    fakeResponse(200, {
      provider_id: 'metric_platform',
      purpose: 'metric_definitions',
      fragments,
      filtered_out: 2,
      latency_ms: 37,
      warnings: ['scope 未授权：context:read']
    })
  )
  const client = createCepClient({ baseUrl: 'http://cep.test', fetchImpl })

  const result = await client.invokeTool({ task: 't', purpose: 'metric_definitions' })

  assert.deepEqual(result, {
    providerId: 'metric_platform',
    purpose: 'metric_definitions',
    fragments,
    filteredOut: 2,
    latencyMs: 37,
    warnings: ['scope 未授权：context:read']
  })
})
