/**
 * 公共门面的装载测试。
 *
 * 为什么必须有这一条：本文件之外的测试都直接用相对路径 import 内部模块
 * （mcp-mount.js、profile-client.js 等），没有一个 import src/index.js。
 * 于是「门面里的 import 语句写错」这件事对测试完全不可见——
 * 曾经真实发生过：某次改动把 export 关键字与函数定义拆开，
 * sanitizeServerName 不再被导出，make claude-test 27 条全绿，
 * 而 make claude-demo 一启动就 SyntaxError。
 *
 * 这条用例只做一件事：真的把门面加载起来，并断言它该有的导出都在。
 * 它不测行为，测的是「这个模块能被 Node 解析并求值」——
 * 这是任何使用者（包括 demo 脚本）的第一步，也是最容易被漏掉的一步。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as facade from '../src/index.js'

test('公共门面能被加载，且核心导出齐全', () => {
  const required = [
    'buildMountPlan',
    'sanitizeServerName',
    'toServerConfig',
    'endpointSignature',
    'buildSystemPrompt',
    'createProfileClient',
    'buildPermissionOptions',
    'DEFAULT_DENIED_TOOLS',
    'KNOWN_CHANNELS'
  ]

  for (const name of required) {
    assert.ok(
      Object.hasOwn(facade, name),
      '公共门面缺少导出 ' + name + '：使用者会拿到 undefined 或在加载时直接报错'
    )
  }
})

test('经门面拿到的 sanitizeServerName 真的可调用', () => {
  // 只断言「存在」不够：导出为 undefined 时 Object.hasOwn 仍为 true
  //（属性存在但值是 undefined），那种情况下调用才会炸。
  assert.equal(typeof facade.sanitizeServerName, 'function')
  assert.equal(facade.sanitizeServerName('a b'), 'a_b')
})

test('经门面构建挂载计划可用（demo 走的就是这条路径）', () => {
  const profile = {
    profile_name: 'facade-scene',
    tools: [
      {
        name: 'query_metric',
        channel: 'mcp',
        channel_config: { transport: 'stdio', command: 'node', args: ['server.js'] },
        provider_id: 'metric_platform'
      }
    ],
    providers: [
      {
        provider_id: 'metric_platform',
        channel: 'mcp',
        channel_config: { transport: 'stdio', command: 'node', args: ['server.js'] }
      }
    ]
  }

  const plan = facade.buildMountPlan(profile, {})
  assert.equal(Object.keys(plan.servers).length, 1)
  assert.deepEqual(plan.allowedTools, ['mcp__metric_platform__query_metric'])
})
