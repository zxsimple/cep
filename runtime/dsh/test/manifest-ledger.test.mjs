/**
 * 本地账本的验收测试（R7）。
 *
 * 【为什么账本要单独测】
 * 运行时自持执行之后，唯一的审计事实来源就是这份本地 JSONL。它必须同时满足
 * 三件事，缺一件都会让「离线仍可工作」变成「离线仍可工作但没有证据」：
 *
 *   1. 字段与线上 Manifest schema 一致（回传时服务端不需要适配，本地文件也能
 *      用同一套读取器解析）；
 *   2. 落盘位置与服务端同构（按记录自身 ts 的 +08:00 日期分目录，标识即文件名）；
 *   3. 回传按 manifest_id 幂等，断网不丢事实，重试有明确上限。
 *
 * 【覆盖】
 *   1. 落盘路径与字段格式；
 *   2. 摘要覆盖除 hash 与 ts 之外的全部字段；
 *   3. 批量上报幂等（同一批两次，第二次全 skipped）；
 *   4. 断网期间不丢，恢复后上报；
 *   5. 单条重试超过 3 次停投并告警（本地文件仍在）；
 *   6. close() 做最后一次回传；
 *   7. ULID 格式与同毫秒单调；
 *   8. 非 success 记录必须带 error，否则拒绝构造。
 *
 * 运行：node --test test/manifest-ledger.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { createJsonTransport } from '../src/cep-client.js'
// 记录构造、摘要、时间戳格式、落盘与重试全部改成直接测 SDK：
// 这些行为现在由 sdk/cep-sdk-ts 负责，测门面只会测到「有没有把参数透传下去」。
// 留在本地的只有标识生成（ULID 单调状态）与回传通道接线。
import {
  OUTCOMES,
  buildLedgerRecord,
  contentDigest,
  postLedgerBatch,
  shanghaiIso
} from '../../../sdk/cep-sdk-ts/index.js'
import { createManifestLedger, newUlid } from '../src/ledger.js'

/** 固定时刻：2026-12-08T14:00:00+08:00，避免用例结果随运行时间漂移。 */
const FIXED_MS = Date.parse('2026-12-08T14:00:00+08:00')

/** 临时 home。 */
let tempHome = null

/** 桩服务：实现按 manifest_id 幂等的批量追加。 */
const stub = { server: null, baseUrl: null, known: new Set(), requests: [], status: 200 }

/** 网络开关与调用记录（用假 fetch 模拟断网，不依赖真实端口）。 */
const net = { offline: false, calls: [] }

/**
 * 造一份形态合法的 Profile（账本只需要 spec_version 与 budget）。
 * @returns {object} Profile。
 */
function profileFor() {
  return {
    schema_version: 1,
    profile_name: 'timeliness-analysis',
    spec_version: '1.0.0',
    spec_hash: 'sha256:deadbeef',
    budget: { max_input: 12000, output_reserve: 3000, degrade_order: ['optional_memory'] },
    stable_sections: [
      { section: 'role_and_constraints', content: '你是时效分析助手。', source: 'prompt://cep/stable/role' }
    ],
    tools: []
  }
}

/**
 * 造一条记录的入参。
 * @param {object} [overrides] 覆盖参数。
 * @returns {object} 入参。
 */
function recordInput(overrides) {
  return {
    profile: profileFor(),
    scene: 'timeliness-analysis',
    principal: 'sub:u-cep-runtime@sf',
    resolvedBy: 'intent_rules',
    tools: [
      {
        name: 'query_metric',
        constraints: { measure: '转运时效', definition_version: 'v2.3', require_source_uri: true },
        authz: { scope: 'metric:read:sc', readonly: true }
      }
    ],
    outcome: 'success',
    error: null,
    decisions: { route: 'local_profile', channel: 'direct' },
    latency: { resolve: 0.042, route: 0, build: 0.117 },
    nowMs: FIXED_MS,
    ...(overrides === undefined ? {} : overrides)
  }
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
 * 可断网的 fetch：断网时抛 ECONNREFUSED（与真实连接被拒同形）。
 * @param {string} url 目标地址。
 * @param {object} init 请求参数。
 * @returns {Promise<Response>} 响应。
 */
async function flakyFetch(url, init) {
  net.calls.push(url)
  if (net.offline) {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:1')
    cause.code = 'ECONNREFUSED'
    throw new TypeError('fetch failed', { cause })
  }
  return globalThis.fetch(url, init)
}

/**
 * 造一条账本实例（回传走可断网通道）。
 * @param {object} [extra] 覆盖参数。
 * @returns {object} ledger 与日志容器。
 */
function ledgerFor(extra) {
  const captured = createLogger()
  const options = extra === undefined ? {} : extra
  const transport = createJsonTransport({
    baseUrl: options.baseUrl === undefined ? stub.baseUrl : options.baseUrl,
    timeoutMs: 3000,
    fetchImpl: flakyFetch
  })
  const ledger = createManifestLedger({
    cepHome: options.cepHome === undefined ? tempHome : options.cepHome,
    transport,
    principal: 'sub:u-cep-runtime@sf',
    logger: captured.logger,
    autoFlush: false,
    now: () => FIXED_MS
  })
  return { ledger, ...captured }
}

before(async () => {
  tempHome = mkdtempSync(join(tmpdir(), 'cep-manifest-ledger-'))
  stub.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
      stub.requests.push({ url: req.url, headers: req.headers, body: raw })

      if (stub.status !== 200) {
        res.writeHead(stub.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'MANIFEST_WRITE_FAILED', message: '落盘失败' } }))
        return
      }
      const records = JSON.parse(raw).records
      const appendedIds = []
      const skippedIds = []
      for (const record of records) {
        if (stub.known.has(record.manifest_id)) {
          skippedIds.push(record.manifest_id)
          continue
        }
        stub.known.add(record.manifest_id)
        appendedIds.push(record.manifest_id)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          appended: appendedIds.length,
          skipped: skippedIds.length,
          appended_ids: appendedIds,
          skipped_ids: skippedIds
        })
      )
    })
  })
  await new Promise((resolve) => stub.server.listen(0, '127.0.0.1', resolve))
  stub.baseUrl = 'http://127.0.0.1:' + String(stub.server.address().port)
})

after(async () => {
  if (stub.server !== null) {
    await new Promise((resolve) => stub.server.close(resolve))
    stub.server = null
  }
  if (tempHome !== null) {
    rmSync(tempHome, { recursive: true, force: true })
    tempHome = null
  }
})

test('本地账本按记录自身日期分目录，字段与线上 schema 一致', () => {
  const { ledger } = ledgerFor()
  const written = ledger.record(recordInput())

  const expectedDir = join(tempHome, 'manifests', '2026-12-08')
  assert.equal(written.path, join(expectedDir, written.record.manifest_id + '.jsonl'), '标识即文件名')
  assert.ok(existsSync(written.path), '文件必须落盘')

  const lines = readFileSync(written.path, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, '一条记录一行')

  const parsed = JSON.parse(lines[0])
  const expectedKeys = [
    'budget_declared',
    'bundle_id',
    'conflicts',
    'decisions',
    'dropped',
    'error',
    'hash',
    'latency_ms',
    'manifest_id',
    'outcome',
    'preloaded',
    'principal_ref',
    'profile',
    'resolved_by',
    'runtime_usage',
    'spec_version',
    'tools_supplied',
    'ts'
  ]
  assert.deepEqual(Object.keys(parsed).sort(), expectedKeys, '字段必须与线上 Manifest 逐字段一致')

  assert.ok(parsed.manifest_id.startsWith('manifest_'), '标识前缀与线上规范一致')
  assert.ok(parsed.bundle_id.startsWith('bundle_'))
  assert.equal(parsed.spec_version, '1.0.0')
  assert.equal(parsed.profile, 'timeliness-analysis')
  assert.equal(parsed.principal_ref, 'sub:u-cep-runtime@sf')
  assert.equal(parsed.resolved_by, 'intent_rules')
  assert.equal(parsed.outcome, 'success')
  assert.equal(parsed.error, null)
  assert.equal(parsed.runtime_usage, null, '用量只能由网关回写，本地落盘时必须是 null')
  assert.deepEqual(parsed.preloaded, [
    { section: 'role_and_constraints', source: 'prompt://cep/stable/role', reason: 'stable' }
  ])
  assert.equal(parsed.tools_supplied[0].name, 'query_metric')
  assert.equal(
    parsed.tools_supplied[0].constraints.definition_version,
    'v2.3',
    '口径版本必须进账本，这是改造前静默丢失的那一项'
  )
  assert.deepEqual(parsed.budget_declared, {
    max_input: 12000,
    output_reserve: 3000,
    degrade_order: ['optional_memory']
  })
  assert.ok(parsed.ts.endsWith('+08:00'), '时间戳必须带时区偏移')
  assert.ok(parsed.ts.startsWith('2026-12-08'), '时间戳按 +08:00 渲染')
  assert.ok(parsed.latency_ms.total >= parsed.latency_ms.resolve + parsed.latency_ms.route + parsed.latency_ms.build - 0.002, '总耗时不小于分项之和')
  assert.ok(parsed.hash.startsWith('sha256:'), '摘要形如 sha256:十六进制')
})

test('摘要覆盖除 hash 与 ts 之外的全部字段', () => {
  const base = recordInput({ manifestId: 'manifest_FIXED1', bundleId: 'bundle_FIXED1' })
  const first = buildLedgerRecord(base)

  // 改一个业务字段，摘要必须变。
  const changed = buildLedgerRecord({ ...base, scene: 'complaint-analysis' })
  assert.notEqual(changed.hash, first.hash, '业务字段变化必须改变摘要')

  // 只改落盘时刻，摘要不变：ts 是落盘时刻，算进去会让同一份内容在不同时刻得到不同摘要。
  const later = buildLedgerRecord({ ...base, nowMs: FIXED_MS + 3600 * 1000 })
  assert.notEqual(later.ts, first.ts, '两次记录的时间戳必须不同')
  assert.equal(later.hash, first.hash, 'ts 不参与摘要')

  // 同一份内容重复计算必须是同一个摘要（可复现）。
  assert.equal(buildLedgerRecord(base).hash, first.hash)
  // 摘要的覆盖范围必须「恰好」是除 hash 与 ts 之外的全部字段：
  // 自己按同一条规则重算，必须逐字节得到记录上的 hash。
  const rest = { ...first }
  delete rest.hash
  delete rest.ts
  assert.equal(contentDigest(rest), first.hash, '摘要覆盖范围必须恰为除 hash 与 ts 之外的全部字段')
})

test('批量上报按 manifest_id 幂等：同一批两次，第二次全跳过', async () => {
  stub.known.clear()
  stub.requests.length = 0
  const transport = createJsonTransport({ baseUrl: stub.baseUrl, timeoutMs: 3000, fetchImpl: flakyFetch })
  const records = [
    buildLedgerRecord(recordInput({ manifestId: 'manifest_BATCH1', bundleId: 'bundle_BATCH1' })),
    buildLedgerRecord(recordInput({ manifestId: 'manifest_BATCH2', bundleId: 'bundle_BATCH2' }))
  ]

  // 回传走 SDK 的 postLedgerBatch：适配器提供的上传函数只负责「发一次 HTTP」，
  // 条数统计与幂等判定由 SDK 做，标识清单由服务端回包取回。
  const upload = async (batch, principal) => {
    const response = await transport.request('POST', '/v1/manifests/batch', {
      headers: { 'X-CEP-Principal': principal },
      body: { records: batch }
    })
    return response.payload === undefined ? {} : response.payload
  }
  const first = await postLedgerBatch(upload, 'sub:u-cep-runtime@sf', records)
  assert.equal(first.appended, 2)
  assert.equal(first.skipped, 0)

  const second = await postLedgerBatch(upload, 'sub:u-cep-runtime@sf', records)
  assert.equal(second.appended, 0, '第二次不得再追加')
  assert.equal(second.skipped, 2, '第二次必须全部计入幂等跳过')
  assert.deepEqual(
    JSON.parse(stub.requests[1].body).records.map((item) => item.manifest_id).sort(),
    ['manifest_BATCH1', 'manifest_BATCH2'],
    '同一条记录必须按原标识重发（幂等靠它，换号就等于写了两份）'
  )
  assert.equal(stub.requests.length, 2, '两次上报各一次往返')
  assert.equal(stub.requests[0].headers['x-cep-principal'], 'sub:u-cep-runtime@sf', '回写必须带主体')
})

test('断网期间账本不丢，恢复后按原标识上报', async () => {
  stub.known.clear()
  stub.requests.length = 0
  net.offline = true
  const { ledger } = ledgerFor()

  const first = ledger.record(recordInput({ manifestId: 'manifest_OFFLINE1', bundleId: 'bundle_OFFLINE1' }))
  const second = ledger.record(recordInput({ manifestId: 'manifest_OFFLINE2', bundleId: 'bundle_OFFLINE2' }))
  assert.equal(ledger.pendingCount(), 2, '两条都必须留在队列里')

  const failed = await ledger.flush()
  assert.equal(failed.appended, 0)
  assert.equal(failed.pending, 2, '断网时队列不得被清空')

  // 本地文件已经在：断网只影响回传，不影响事实落盘。
  assert.ok(existsSync(first.path))
  assert.ok(existsSync(second.path))

  net.offline = false
  const recovered = await ledger.flush()
  assert.equal(recovered.appended, 2, '恢复后必须补报')
  assert.equal(recovered.pending, 0)
  assert.deepEqual(
    stub.requests.at(-1) === undefined ? [] : JSON.parse(stub.requests.at(-1).body).records.map((item) => item.manifest_id).sort(),
    ['manifest_OFFLINE1', 'manifest_OFFLINE2'],
    '补报必须用原标识，不能换号重发'
  )
})

test('单条重试超过 3 次后停投并告警，本地文件仍然保留', async () => {
  stub.requests.length = 0
  net.offline = true
  const { ledger, warns } = ledgerFor()

  const written = ledger.record(recordInput({ manifestId: 'manifest_RETRY1', bundleId: 'bundle_RETRY1' }))

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await ledger.flush()
    assert.equal(result.dropped, 0, '第 ' + String(attempt) + ' 次失败不得立刻丢弃')
    assert.equal(ledger.pendingCount(), 1)
  }

  const capped = await ledger.flush()
  assert.equal(capped.dropped, 1, '第 4 次仍失败必须停止重试')
  assert.equal(ledger.pendingCount(), 0, '停投后队列清空，避免一条坏记录拖住整个队列')
  assert.ok(
    warns.some((text) => text.includes('重试') && text.includes('manifest_RETRY1')),
    '必须留下含标识的告警'
  )
  assert.ok(
    warns.some((text) => text.includes('数据未丢失')),
    '告警必须说明本地文件仍在，否则运维会以为丢了数据'
  )
  assert.ok(existsSync(written.path), '本地文件必须是最后的事实')

  net.offline = false
})

test('close() 停掉定时器并做最后一次回传', async () => {
  stub.known.clear()
  stub.requests.length = 0
  net.offline = false
  const captured = createLogger()
  const transport = createJsonTransport({ baseUrl: stub.baseUrl, timeoutMs: 3000, fetchImpl: flakyFetch })
  const ledger = createManifestLedger({
    cepHome: tempHome,
    transport,
    principal: 'sub:u-cep-runtime@sf',
    logger: captured.logger,
    autoFlush: true,
    batchIntervalMs: 60000,
    retryDelayMs: 60000,
    now: () => FIXED_MS
  })

  ledger.record(recordInput({ manifestId: 'manifest_CLOSE1', bundleId: 'bundle_CLOSE1' }))
  const result = await ledger.close()
  assert.equal(result.appended, 1, '关停时必须把队列里的记录发出去')
  assert.equal(ledger.pendingCount(), 0)
})

test('ULID 为 26 位 Crockford Base32，同毫秒内严格递增', () => {
  const values = []
  for (let index = 0; index < 32; index += 1) values.push(newUlid(FIXED_MS))
  for (const value of values) {
    assert.equal(value.length, 26)
    assert.match(value, /^[0-9A-HJKMNP-TV-Z]{26}$/, '字符表必须与 Crockford Base32 一致')
  }
  const sorted = values.slice().sort()
  assert.deepEqual(sorted, values, '同毫秒内必须严格递增，可直接按字典序排序')
})

test('非 success 记录必须带 error，否则拒绝构造', () => {
  assert.throws(
    () => buildLedgerRecord(recordInput({ outcome: 'blocked', error: null })),
    (error) => {
      assert.equal(error.name, 'TypeError')
      assert.ok(error.message.includes('error'))
      return true
    }
  )

  const blocked = buildLedgerRecord(
    recordInput({ outcome: 'blocked', error: { code: 'SCENE_PROFILE_UNAVAILABLE', message: '本地无该场景缓存' } })
  )
  assert.equal(blocked.outcome, 'blocked')
  assert.equal(blocked.error.code, 'SCENE_PROFILE_UNAVAILABLE')
  assert.ok(OUTCOMES.includes(blocked.outcome))
})

test('账本 ts 精确到微秒并固定 +08:00 偏移（D6）', () => {
  // D6 裁决：精度以微秒为准。SDK 的口径是「毫秒为零时不写小数部分」——
  // 同一时刻只有一种字符串写法，按 ts 排序才稳定。因此两个分支都要验：
  const whole = shanghaiIso(FIXED_MS)
  assert.equal(whole, '2026-12-08T14:00:00+08:00', '毫秒为零时不写 .000000')
  assert.match(whole, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/)

  const fractional = shanghaiIso(FIXED_MS + 123)
  assert.equal(fractional, '2026-12-08T14:00:00.123000+08:00', '非零毫秒必须补齐六位微秒')
  assert.match(fractional, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+08:00$/)

  const record = buildLedgerRecord(recordInput({ nowMs: FIXED_MS + 123 }))
  assert.equal(record.ts, fractional, '记录里的 ts 必须逐字节等于同口径渲染结果')
})

test('账本目录按日期分桶，不同日期落到不同目录', () => {
  const { ledger } = ledgerFor()
  const written = ledger.record(recordInput({ nowMs: Date.parse('2026-12-09T01:00:00+08:00'), manifestId: 'manifest_NEXTDAY', bundleId: 'bundle_NEXTDAY' }))
  assert.ok(written.path.includes(join('manifests', '2026-12-09')), '跨零点记录必须落到自己那一天')
  const dirs = readdirSync(join(tempHome, 'manifests')).sort()
  assert.ok(dirs.includes('2026-12-08') && dirs.includes('2026-12-09'))
})
