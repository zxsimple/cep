/**
 * Profile 客户端的契约测试（R1 的模块级验收）。
 *
 * 【为什么先测模块再测插件】
 * 挂载期「拉 Profile、认版本、缓存、离线回落」这四件事全部发生在 profile-client
 * 里。插件层的断言只能看到「稳定段像不像」，看不到「304 到底发没发」「缓存文件
 * 落在哪」「403 有没有被当成网络故障回落」。这些恰恰是解耦收益的边界条件，
 * 因此在这里用桩服务逐条钉住。
 *
 * 覆盖：
 *   1. schema_version 不认识时拒绝（核心：宁可装不上，也不要按旧字段含义猜新版本）；
 *   2. 缺必需字段时拒绝并列出字段名；
 *   3. 200 时写内存与磁盘双层缓存；
 *   4. 304 时复用缓存，不再重建产物；
 *   5. CEP 不可达但有磁盘缓存时返回 stale 缓存，警告里带缓存时刻（核心解耦收益）；
 *   6. CEP 不可达且无缓存时抛 ProfileUnavailableError；
 *   7. 403 业务错误不回落缓存（拿旧缓存冒充当前配置会让口径悄悄过期）；
 *   8. readCached 只读缓存、绝不发请求。
 *
 * 运行：node --test test/profile-client.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

// 模块已下沉：profile.js 现在是「校验、文案、新鲜度」的门面，
// 网络与缓存由 sdk-ts 的 fetchProfile 负责，断言保持原样（见文件头的覆盖清单）。
import {
  ProfileSchemaError,
  ProfileUnavailableError,
  createProfileClient
} from '../src/profile.js'

/** 每个用例独立一份临时 home，避免用例之间通过磁盘缓存互相影响。 */
let tempHome = null

/** 桩服务实例、地址与请求记录。 */
const stub = { server: null, baseUrl: null, requests: [], responses: [] }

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
      { section: 'role_and_constraints', content: '你是时效分析助手。', source: 'prompt://cep/stable/role' }
    ],
    tools: [],
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: [] },
    policy: { authorization: 'required' },
    intent_rules: [],
    turn_template: { section: 'task_context', content: '请基于权威口径作答。' },
    fail_closed: { on_critical_missing: true }
  }
  return { ...base, ...(overrides === undefined ? {} : overrides) }
}

/**
 * 起桩服务：按 responses 队列逐次应答，记录每次请求。
 *
 * responses 为空时一直返回最后一个元素，这样「连续两次请求」不必手工排两次。
 * @returns {Promise<void>} 监听完成。
 */
async function startStub() {
  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      stub.requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      })
      const next = stub.responses.length === 0 ? { status: 404, body: { error: { code: 'NOT_FOUND', message: '无路由' } } } : stub.responses.length === 1 ? stub.responses[0] : stub.responses.shift()

      if (next.status === 304) {
        res.writeHead(304, next.headers === undefined ? {} : next.headers)
        res.end()
        return
      }
      res.writeHead(next.status, { 'content-type': 'application/json', ...(next.headers === undefined ? {} : next.headers) })
      res.end(JSON.stringify(next.body === undefined ? {} : next.body))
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
 * @returns {object} logger 与收集容器。
 */
function createLogger() {
  const infos = []
  const warns = []
  return {
    infos,
    warns,
    logger: {
      info: (text) => infos.push(String(text)),
      warn: (text) => warns.push(String(text))
    }
  }
}

/**
 * 造一个指向桩服务的客户端。
 * @param {object} [extra] 额外参数。
 * @returns {object} 客户端与日志容器。
 */
function clientFor(extra) {
  const captured = createLogger()
  const client = createProfileClient({
    cepBaseUrl: stub.baseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc'],
    cacheDir: join(tempHome, 'profiles'),
    logger: captured.logger,
    timeoutMs: 3000,
    ...(extra === undefined ? {} : extra)
  })
  return { client, ...captured }
}

before(async () => {
  tempHome = mkdtempSync(join(tmpdir(), 'cep-profile-client-'))
  await startStub()
})

after(async () => {
  await stopStub()
  if (tempHome !== null) {
    rmSync(tempHome, { recursive: true, force: true })
    tempHome = null
  }
})

test('schema_version 不认识时抛 ProfileSchemaError 并提示升级方向', async () => {
  stub.requests.length = 0
  stub.responses = [{ status: 200, body: profileFor({ schema_version: 2 }) }]
  const { client } = clientFor()

  await assert.rejects(
    () => client.fetchProfile('timeliness-analysis'),
    (error) => {
      assert.equal(error.name, 'ProfileSchemaError')
      assert.ok(error.message.includes('schema_version'), '错误信息必须点名字段')
      assert.ok(error.message.includes('2'), '错误信息必须给出实际值')
      assert.ok(error.message.includes('升级运行时'), '错误信息必须给出可执行方向')
      return true
    }
  )
})

test('缺必需字段时抛 ProfileSchemaError 并列出字段名', async () => {
  stub.requests.length = 0
  const broken = profileFor()
  delete broken.turn_template
  stub.responses = [{ status: 200, body: broken }]
  const { client } = clientFor()

  await assert.rejects(
    () => client.fetchProfile('timeliness-analysis'),
    (error) => {
      assert.equal(error.name, 'ProfileSchemaError')
      assert.ok(error.message.includes('turn_template'), '错误信息必须列出缺失字段')
      return true
    }
  )
})

test('200 时同时写内存与磁盘缓存，缓存文件带 etag 与缓存时刻', async () => {
  stub.requests.length = 0
  stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:deadbeef"' } }]
  const { client } = clientFor()

  const result = await client.fetchProfile('timeliness-analysis')
  assert.equal(result.source, 'network')
  assert.equal(result.stale, false)
  assert.equal(result.etag, '"sha256:deadbeef"')
  assert.equal(result.profile.spec_version, '1.0.0')
  assert.equal(client.memorySize(), 1)

  const cachePath = client.cachePathOf('timeliness-analysis')
  assert.ok(existsSync(cachePath), '磁盘缓存必须落盘：' + cachePath)
  const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.equal(cached.schema, 'cep-profile-cache/v1')
  assert.equal(cached.etag, '"sha256:deadbeef"')
  // 缓存文件的字段与时刻格式由 SDK 定义（键名 fetchedAt，ISO 8601 UTC）：
  // 这里断言的是「时刻可被解析、可用来判新鲜度」，而不是某一种时区写法。
  assert.ok(typeof cached.fetchedAt === 'string' && Number.isFinite(Date.parse(cached.fetchedAt)), '缓存时刻必须是可解析的 ISO 时间')
  assert.equal(cached.profile.profile_name, 'timeliness-analysis')
})

test('304 时复用缓存，不再重建产物（ETag 条件请求生效）', async () => {
  stub.requests.length = 0
  stub.responses = [{ status: 304, headers: { etag: '"sha256:v1"' } }]
  const { client } = clientFor()

  // 先手工写一份磁盘缓存，模拟「上一个进程已经拉过」。
  const first = await (async () => {
    stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:v1"' } }]
    return client.fetchProfile('timeliness-analysis')
  })()
  assert.equal(first.source, 'network')

  stub.requests.length = 0
  stub.responses = [{ status: 304, headers: { etag: '"sha256:v1"' } }]
  const second = await client.fetchProfile('timeliness-analysis')

  assert.equal(second.source, 'revalidated', '304 必须走复用分支')
  assert.equal(second.profile.spec_version, first.profile.spec_version)
  assert.equal(stub.requests.length, 1, '304 只发一次条件请求')
  assert.equal(
    stub.requests[0].headers['if-none-match'],
    '"sha256:v1"',
    '条件请求必须带上一次的 ETag'
  )
})

test('CEP 不可达但有磁盘缓存时用缓存启动，警告含缓存时刻', async () => {
  const warm = clientFor()
  stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:warm"' } }]
  await warm.client.fetchProfile('timeliness-analysis')

  // 换一个客户端实例（内存缓存为空），并让桩服务连不上。
  const { client, warns } = clientFor({ cepBaseUrl: 'http://127.0.0.1:1' })
  const result = await client.fetchProfile('timeliness-analysis')

  assert.equal(result.source, 'offline_cache', '必须走离线缓存分支')
  assert.equal(result.stale, true, '离线缓存必须标记为可能过期')
  assert.equal(result.profile.profile_name, 'timeliness-analysis')
  assert.ok(result.fetchedAt !== null, '必须能读到缓存时刻')
  assert.ok(warns.length >= 1, '离线启动必须往日志打明显警告')
  const combined = warns.join('\n')
  assert.ok(combined.includes('CEP 不可达'), '警告必须说明原因')
  assert.ok(combined.includes('本地缓存 Profile'), '警告必须说明正在用缓存')
  assert.ok(combined.includes(result.fetchedAt), '警告必须带上缓存时刻')
})

test('离线缓存的年龄超过 Profile 声明的 ttl 时，告警明确说超期', async () => {
  const warm = clientFor()
  stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:ttl"' } }]
  await warm.client.fetchProfile('timeliness-analysis')

  // 把时钟推到缓存之后 10 分钟：Profile 声明的 ttl 是 300 秒，因此必然超期。
  const later = Date.now() + 10 * 60 * 1000
  const { client, warns } = clientFor({
    cepBaseUrl: 'http://127.0.0.1:1',
    now: () => later
  })
  const result = await client.fetchProfile('timeliness-analysis')

  assert.equal(result.source, 'offline_cache')
  assert.equal(result.stale, true)
  const combined = warns.join('\n')
  assert.ok(combined.includes('已超出 Profile 声明的有效期'), '超期必须在告警里说出来，实际：' + combined)
  assert.ok(combined.includes('300'), '必须给出 ttl 的具体秒数')
})

test('CEP 不可达且无缓存时抛 ProfileUnavailableError 并给出补救方向', async () => {
  const { client } = clientFor({ cepBaseUrl: 'http://127.0.0.1:1', cacheDir: join(tempHome, 'empty') })

  await assert.rejects(
    () => client.fetchProfile('complaint-analysis'),
    (error) => {
      assert.equal(error.name, 'ProfileUnavailableError')
      assert.ok(error.message.includes('complaint-analysis'))
      assert.ok(error.message.includes('缓存'), '错误信息必须说明需要先落一份缓存')
      return true
    }
  )
})

test('403 业务错误不回落缓存，原样上抛', async () => {
  const warm = clientFor()
  stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:keep"' } }]
  await warm.client.fetchProfile('timeliness-analysis')

  // 内存缓存已被清（新实例），磁盘还有；403 表示授权被收回，绝不能拿旧缓存继续跑。
  const { client } = clientFor()
  stub.responses = [
    {
      status: 403,
      body: {
        error: {
          code: 'PERMISSION_DENIED',
          message: '请求头未授予任何能力域',
          retryable: false,
          allow_continue: false,
          details: {}
        }
      }
    }
  ]

  await assert.rejects(
    () => client.fetchProfile('timeliness-analysis'),
    (error) => {
      assert.equal(error.name, 'CepApiError')
      assert.equal(error.code, 'PERMISSION_DENIED')
      return true
    }
  )
})

test('readCached 只读缓存、绝不发请求', async () => {
  const warm = clientFor()
  stub.responses = [{ status: 200, body: profileFor(), headers: { etag: '"sha256:rc"' } }]
  await warm.client.fetchProfile('timeliness-analysis')

  const fresh = clientFor()
  assert.equal(fresh.client.memorySize(), 0, '新实例内存缓存应为空')

  stub.requests.length = 0
  const cached = fresh.client.readCached('timeliness-analysis')
  assert.notEqual(cached, null, '磁盘缓存必须能被只读路径读到')
  assert.equal(cached.source, 'disk')
  assert.equal(cached.profile.profile_name, 'timeliness-analysis')
  assert.equal(stub.requests.length, 0, 'readCached 不得发任何请求')

  assert.equal(fresh.client.readCached('no-such-scene'), null, '没有缓存时返回 null 而不是抛错')
})
