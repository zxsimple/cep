/**
 * CLI 通道测试：参数模板展开、非法占位符报错、环境最小集（D3）、执行与输出错误。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import {
  createCliChannel,
  expandTemplate,
  expandArgsTemplate,
  CliConfigError,
  CliExecutionError,
  CliOutputError
} from '../src/index.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/cli-fixture.mjs', import.meta.url))

/**
 * 造一个执行测试桩的通道。
 * @param {object} config 覆盖 channel_config 的字段。
 * @param {object} extra 覆盖其它选项。
 * @returns {object} 通道对象。
 */
function makeChannel(config, extra) {
  const channelConfig = {
    command: 'node',
    args_template: FIXTURE,
    env: {},
    ...config
  }
  return createCliChannel({
    channelConfig,
    nodeExecutable: process.execPath,
    timeoutMs: 10000,
    ...extra
  })
}

/**
 * 从返回值里取出测试桩打印的 payload。
 * @param {object} result invoke 的返回。
 * @returns {object} payload。
 */
function payloadOf(result) {
  assert.equal(Array.isArray(result.fragments), true)
  return JSON.parse(result.fragments[0].content)
}

test('参数模板按占位符展开成真实参数', async () => {
  const channel = makeChannel({
    args_template: FIXTURE + ' --measure {measure} --mode readonly'
  })
  const result = await channel.invoke('cepctl_health', { measure: '转运时效' })
  const payload = payloadOf(result)

  assert.deepEqual(payload.argv, ['--measure', '转运时效', '--mode', 'readonly'])
  assert.equal(result.diagnostics.exitCode, 0)
})

test('环境只下发最小集：不继承宿主 process.env（D3）', async () => {
  process.env.CEP_SDK_HOST_SECRET = 'must-not-leak'
  try {
    const channel = makeChannel(
      { env: { DECLARED: '1', DROPPED: 42 } },
      { providerEnv: { PROVIDER_TOKEN: 'token', EMPTY: '' } }
    )
    const payload = payloadOf(await channel.invoke('cepctl_health', {}))

    assert.equal(Object.hasOwn(payload.env, 'CEP_SDK_HOST_SECRET'), false)
    assert.equal(payload.env.DECLARED, '1')
    assert.equal(payload.env.PROVIDER_TOKEN, 'token')
    assert.equal(Object.hasOwn(payload.env, 'DROPPED'), false)
    assert.equal(Object.hasOwn(payload.env, 'EMPTY'), false)
  } finally {
    delete process.env.CEP_SDK_HOST_SECRET
  }
})

test('非法占位符在配置期就报错，不带着坑去执行', () => {
  assert.throws(
    () => expandTemplate('{max-results}', { max_results: 5 }),
    (error) => {
      assert.equal(error instanceof CliConfigError, true)
      assert.equal(error.message.includes('无法解析的占位符'), true)
      return true
    }
  )
})

test('未声明的占位符直接报错，绝不替换成空串', () => {
  assert.throws(
    () => expandTemplate('--measure {measure}', {}),
    (error) => {
      assert.equal(error instanceof CliConfigError, true)
      assert.equal(error.message.includes('没有对应的取值'), true)
      return true
    }
  )
})

test('字符串模板先切分再替换：参数值里的空格不会被切碎', () => {
  const argv = expandArgsTemplate('--q {query} --n 3', { query: '华南 转运 时效' })
  assert.deepEqual(argv, ['--q', '华南 转运 时效', '--n', '3'])
})

test('非零退出码抛 CliExecutionError 并带原文', async () => {
  const channel = makeChannel({ args_template: FIXTURE + ' --fail' })
  await assert.rejects(
    channel.invoke('cepctl_health', {}),
    (error) => {
      assert.equal(error instanceof CliExecutionError, true)
      assert.equal(error.message.includes('非零退出码'), true)
      assert.equal(error.message.includes('3'), true)
      return true
    }
  )
})

test('stdout 不是 JSON 抛 CliOutputError 并带原文', async () => {
  const channel = makeChannel({ args_template: FIXTURE + ' --bad' })
  await assert.rejects(
    channel.invoke('cepctl_health', {}),
    (error) => {
      assert.equal(error instanceof CliOutputError, true)
      assert.equal(error.message.includes('不是合法 JSON'), true)
      assert.equal(error.message.includes('这根本不是 JSON'), true)
      return true
    }
  )
})

test('命令行里裸命令名保持原样，不带路径分隔符的相对命令才按根锚定', () => {
  const channel = makeChannel({ command: 'cepctl', args_template: 'health' })
  assert.equal(channel.describe().command, 'cepctl')
})
