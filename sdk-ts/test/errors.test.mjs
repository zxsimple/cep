/**
 * 错误类型测试：跨包 instanceof 不成立时，仍能按形态识别「CEP 明确拒绝」。
 *
 * 对应改造方案里的 R2：如果判定只靠 instanceof，403/404 的 Fail-Closed 会退化成
 * failOpen —— 本该阻断的请求被当成网络抖动放过去，模型继续用错口径作答。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CepApiError,
  CepUnavailableError,
  MountConfigError,
  isCepApiError,
  isCepUnavailableError,
  shouldFailClosed,
  classifyCepError
} from '../src/index.js'

/**
 * 模拟另一个包里的同名错误类：字段形状一致，原型链完全不同。
 */
class ForeignCepApiError extends Error {
  constructor(fields) {
    super(fields.message === undefined ? 'foreign' : fields.message)
    this.name = 'CepApiError'
    this.code = fields.code
    this.status = fields.status
    this.allowContinue = fields.allowContinue === true
    this.details = fields.details === undefined ? {} : fields.details
  }
}

test('形状对但类不同的 403 必须被识别为业务拒绝（Fail-Closed）', () => {
  const foreign = new ForeignCepApiError({ code: 'scope_denied', status: 403 })

  assert.equal(foreign instanceof CepApiError, false)
  assert.equal(isCepApiError(foreign), true)
  assert.equal(shouldFailClosed(foreign), true)
  assert.equal(classifyCepError(foreign), 'api')
})

test('只有 code 没有 status 的旧包错误也能识别', () => {
  const foreign = new ForeignCepApiError({ code: 'cep_api_error', status: undefined })
  assert.equal(isCepApiError(foreign), true)
})

test('状态码只挂在 details 上时也要能识别', () => {
  const error = Object.assign(new Error('nested status'), { name: 'RuntimeCepError', details: { status: 404 } })
  assert.equal(isCepApiError(error), true)
})

test('服务端说 can continue 的 403 不算 Fail-Closed（不升级成整体失败）', () => {
  const foreign = new ForeignCepApiError({ code: 'quota_soft', status: 403, allowContinue: true })
  assert.equal(isCepApiError(foreign), false)
  assert.equal(shouldFailClosed(foreign), false)
})

test('不可达与业务拒绝必须分开归类', () => {
  const unavailable = Object.assign(new Error('down'), { name: 'CepUnavailableError', code: 'cep_unavailable' })
  assert.equal(isCepApiError(unavailable), false)
  assert.equal(isCepUnavailableError(unavailable), true)
  assert.equal(classifyCepError(unavailable), 'unavailable')

  const serverError = Object.assign(new Error('bad gateway'), { status: 502 })
  assert.equal(isCepUnavailableError(serverError), true)

  const socketError = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })
  assert.equal(classifyCepError(socketError), 'other')
})

test('SDK 自己抛的错误带三个可识别字段', () => {
  const config = new MountConfigError('缺 transport。')
  assert.equal(config.code, 'mount_config_error')
  assert.equal(config.status, null)
  assert.equal(config.allowContinue, false)
  assert.equal(classifyCepError(config), 'other')

  const api = new CepApiError({ status: 422, message: '场景不可装载。' })
  assert.equal(api.code, 'cep_api_error')
  assert.equal(api.status, 422)
  assert.equal(api.allowContinue, false)
  assert.equal(isCepApiError(api), true)

  const unavailable = new CepUnavailableError('连不上。')
  assert.equal(unavailable.code, 'cep_unavailable')
  assert.equal(unavailable.allowContinue, true)
  assert.equal(isCepUnavailableError(unavailable), true)
})
