/**
 * Profile 客户端测试：ETag 条件请求、磁盘缓存、离线回落、拒绝不降级。
 *
 * 这些都属于「需要网络与磁盘」的行为，因此不进契约用例（契约只锁纯函数），
 * 留在本文件里用注入的 fetch 与临时缓存目录验证。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  fetchProfile,
  readCachedProfile,
  profileCachePath,
  isCepApiError,
  ProfileUnavailableError,
  ProfileSchemaError
} from '../src/index.js'

const PROFILE = {
  schema_version: 1,
  profile_name: 'scene-a',
  spec_version: '1.0.0',
  spec_hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  stable_sections: [{ section: 'role', content: '你是助手。', source: 's://role' }],
  tools: [],
  providers: []
}

/**
 * 造一个最小 fetch 响应。
 * @param {object} init {status, headers, body}。
 * @returns {object} 响应对象。
 */
function makeResponse(init) {
  const status = init.status
  const headers = init.headers === undefined ? {} : init.headers
  const body = init.body === undefined ? '' : init.body
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase()
        for (const candidate of Object.keys(headers)) {
          if (candidate.toLowerCase() === key) return headers[candidate]
        }
        return null
      }
    },
    async text() {
      return body
    },
    async json() {
      return JSON.parse(body)
    }
  }
}

/**
 * 建一个临时缓存目录并在测试结束后清理。
 * @param {object} t node:test 的上下文。
 * @returns {string} 目录路径。
 */
function tempCacheDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cep-sdk-profile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('首次拉取走网络，并把服务端 ETag 与 Profile 一起落盘', async (t) => {
  const cacheDir = tempCacheDir(t)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return makeResponse({ status: 200, headers: { etag: '"v1"' }, body: JSON.stringify(PROFILE) })
  }

  const profile = await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl,
    principal: 'sub:u-cep@sf',
    scopes: ['metric:read', 'rag:read']
  })

  assert.equal(profile.source, 'network')
  assert.equal(profile.profile_name, 'scene-a')
  assert.equal(calls[0].url, 'http://cep.test/v1/profiles/scene-a')
  assert.equal(calls[0].init.headers['X-CEP-Principal'], 'sub:u-cep@sf')
  assert.equal(calls[0].init.headers['X-CEP-Scopes'], 'metric:read,rag:read')
  assert.equal(calls[0].init.headers['If-None-Match'], undefined)

  assert.equal(existsSync(profileCachePath(cacheDir, 'scene-a')), true)
  const cached = readCachedProfile({ cacheDir, scene: 'scene-a' })
  assert.equal(cached.etag, '"v1"')
  assert.equal(typeof cached.fetchedAt, 'string')
  assert.equal(cached.profile.spec_hash, PROFILE.spec_hash)
})

test('拿到 304 时复用缓存并发条件请求', async (t) => {
  const cacheDir = tempCacheDir(t)
  let round = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    round += 1
    if (round === 1) {
      return makeResponse({ status: 200, headers: { etag: '"v1"' }, body: JSON.stringify(PROFILE) })
    }
    return makeResponse({ status: 304, headers: { etag: '"v1"' }, body: '' })
  }

  const first = await fetchProfile({ cepBaseUrl: 'http://cep.test', scene: 'scene-a', cacheDir, fetchImpl })
  const second = await fetchProfile({ cepBaseUrl: 'http://cep.test', scene: 'scene-a', cacheDir, fetchImpl })

  assert.equal(first.source, 'network')
  assert.equal(second.source, 'revalidated')
  assert.equal(second.profile_name, 'scene-a')
  assert.equal(calls[1].headers['If-None-Match'], '"v1"')
  assert.equal(second.fetchedAt, first.fetchedAt)
})

test('CEP 不可达且有缓存时回落缓存，并告警（含缓存时刻）', async (t) => {
  const cacheDir = tempCacheDir(t)
  await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl: async () =>
      makeResponse({ status: 200, headers: { etag: '"v1"' }, body: JSON.stringify(PROFILE) })
  })

  const warnings = []
  const profile = await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
    logger: { info: () => {}, warn: (text) => warnings.push(text) }
  })

  assert.equal(profile.source, 'offline_cache')
  assert.equal(profile.stale, true)
  assert.equal(profile.profile_name, 'scene-a')
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].includes('缓存时刻='), true)
  assert.equal(warnings[0].includes('ECONNREFUSED'), true)
})

test('CEP 不可达且无缓存时必须抛 ProfileUnavailableError，不能凭默认值启动', async (t) => {
  const cacheDir = tempCacheDir(t)
  await assert.rejects(
    fetchProfile({
      cepBaseUrl: 'http://cep.test',
      scene: 'scene-a',
      cacheDir,
      fetchImpl: async () => {
        throw new Error('ENOTFOUND')
      }
    }),
    (error) => {
      assert.equal(error.name, 'ProfileUnavailableError')
      assert.equal(error instanceof ProfileUnavailableError, true)
      assert.equal(error.allowContinue, true)
      assert.equal(error.message.includes('缓存'), true)
      return true
    }
  )
})

test('CEP 明确拒绝（403）时原样上抛，不许用旧缓存冒充当前口径', async (t) => {
  const cacheDir = tempCacheDir(t)
  await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl: async () =>
      makeResponse({ status: 200, headers: { etag: '"v1"' }, body: JSON.stringify(PROFILE) })
  })

  await assert.rejects(
    fetchProfile({
      cepBaseUrl: 'http://cep.test',
      scene: 'scene-a',
      cacheDir,
      fetchImpl: async () => makeResponse({ status: 403, body: '{"code":"scope_denied"}' })
    }),
    (error) => {
      assert.equal(error.name, 'CepApiError')
      assert.equal(error.status, 403)
      assert.equal(error.allowContinue, false)
      assert.equal(isCepApiError(error), true)
      assert.equal(error.message.includes('403'), true)
      return true
    }
  )
})

test('schema_version 不认识时抛 ProfileSchemaError（拒绝启动而不是兼容猜测）', async (t) => {
  const cacheDir = tempCacheDir(t)
  const future = { ...PROFILE, schema_version: 2 }
  await assert.rejects(
    fetchProfile({
      cepBaseUrl: 'http://cep.test',
      scene: 'scene-a',
      cacheDir,
      fetchImpl: async () => makeResponse({ status: 200, body: JSON.stringify(future) })
    }),
    (error) => {
      assert.equal(error.name, 'ProfileSchemaError')
      assert.equal(error instanceof ProfileSchemaError, true)
      assert.equal(error.allowContinue, false)
      assert.equal(error.message.includes('schema_version'), true)
      return true
    }
  )
})

test('5xx 属于「这次没拿到」：有缓存时回落，不当作业务拒绝', async (t) => {
  const cacheDir = tempCacheDir(t)
  await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl: async () =>
      makeResponse({ status: 200, headers: { etag: '"v1"' }, body: JSON.stringify(PROFILE) })
  })

  const profile = await fetchProfile({
    cepBaseUrl: 'http://cep.test',
    scene: 'scene-a',
    cacheDir,
    fetchImpl: async () => makeResponse({ status: 503, body: 'upstream down' }),
    logger: { info: () => {}, warn: () => {} }
  })
  assert.equal(profile.source, 'offline_cache')
})
