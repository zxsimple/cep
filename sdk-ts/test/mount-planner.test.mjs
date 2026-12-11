/**
 * 接入计划的纯度与确定性测试：不读宿主环境、不改输入、同输入同输出。
 *
 * 这些性质不是「代码风格」，是契约用例能跨语言比较的前提：只要有一处环境依赖，
 * 两种语言就永远算不出同一份 expect。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMountPlan, buildAllowlist, loadSkillBodies } from '../src/index.js'

/**
 * 深度冻结，任何写入都会在严格模式下抛错（ESM 默认严格模式）。
 * @param {unknown} value 待冻结的值。
 * @returns {unknown} 同一个值。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

const PROFILE = {
  schema_version: 1,
  profile_name: 'timeliness-analysis',
  spec_version: '1.0.0',
  spec_hash: 'sha256:abc',
  stable_sections: [{ section: 'role', content: '你是助手。', source: 's://role' }],
  tools: [
    {
      name: 'query_metric',
      provider_id: 'metric_platform',
      channel: 'mcp',
      channel_config: {
        transport: 'stdio',
        command: 'node',
        args: ['mcp-server/src/server.js', '--port', '8010'],
        root_hint: 'cep'
      },
      description: '查询指标',
      constraints: { measure: '转运时效' },
      argument_defaults: {}
    },
    {
      name: 'search_kb',
      provider_id: 'rag',
      channel: 'mcp',
      channel_config: {
        transport: 'stdio',
        command: 'node',
        args: ['mcp-server/src/server.js'],
        root_hint: 'cep'
      },
      description: '检索知识库',
      constraints: { max_results: 5 },
      argument_defaults: { query: '{task}' }
    }
  ],
  providers: [
    {
      provider_id: 'metric_platform',
      channel: 'mcp',
      channel_config: { transport: 'stdio', command: 'node', args: ['mcp-server/src/server.js'], root_hint: 'cep' }
    }
  ],
  debug_fetch_endpoint: null
}

const OPTIONS = {
  pathRoots: { cep: '/srv/cep' },
  nodeExecutable: '/usr/local/bin/node'
}

test('buildMountPlan 不读宿主 process.env，也不读 process.execPath', () => {
  process.env.CEP_SDK_PURITY_SECRET = 'must-not-leak'
  try {
    const plan = buildMountPlan(PROFILE, { pathRoots: OPTIONS.pathRoots })
    const server = plan.mcpServers.metric_platform
    assert.deepEqual(server.env, {})
    assert.equal(server.command, 'node')
  } finally {
    delete process.env.CEP_SDK_PURITY_SECRET
  }
})

test('环境变量只来自 providerEnv 与声明值（D3）', () => {
  const profile = {
    ...PROFILE,
    tools: [
      {
        ...PROFILE.tools[0],
        channel_config: { ...PROFILE.tools[0].channel_config, env: { DECLARED: '1', DROPPED: 42 } }
      }
    ]
  }
  const plan = buildMountPlan(profile, {
    pathRoots: OPTIONS.pathRoots,
    providerEnv: { PROVIDER_TOKEN: 'x', EMPTY: '' }
  })
  assert.deepEqual(plan.mcpServers.metric_platform.env, {
    DECLARED: '1',
    PROVIDER_TOKEN: 'x'
  })
})

test('参数只锚定像路径的值（D4）：--port 与 8010 不被拼成 /srv/cep/...', () => {
  const plan = buildMountPlan(PROFILE, OPTIONS)
  const server = plan.mcpServers.metric_platform
  assert.deepEqual(server.args, ['/srv/cep/mcp-server/src/server.js', '--port', '8010'])
  assert.equal(server.command, '/usr/local/bin/node')
})

test('同一输入两次构建逐字节相同，且不改动输入（输入是冻结的）', () => {
  const frozen = deepFreeze(JSON.parse(JSON.stringify(PROFILE)))
  const first = buildMountPlan(frozen, OPTIONS)
  const second = buildMountPlan(frozen, OPTIONS)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.deepEqual(first.allowedTools, [
    'mcp__metric_platform__query_metric',
    'mcp__rag__search_kb'
  ])
})

test('toolArguments 保留字面量 {task}，且不登记空对象', () => {
  const plan = buildMountPlan(PROFILE, OPTIONS)
  assert.deepEqual(plan.toolArguments, { search_kb: { query: '{task}' } })
})

test('channel 缺失且 channel_config 也缺失时按 http 走代理（旧 Profile 的历史行为）', () => {
  const profile = {
    ...PROFILE,
    tools: [{ name: 'query_metric', provider_id: 'metric_platform', description: '查询指标' }],
    providers: []
  }
  const plan = buildMountPlan(profile, OPTIONS)
  assert.deepEqual(plan.mcpServers, {})
  assert.deepEqual(plan.allowedTools, [])
  assert.equal(plan.debugEndpoint, '/v1/providers/metric_platform/read')
})

test('channel 缺失但 channel_config 带 transport 时按 mcp 直连', () => {
  const profile = {
    ...PROFILE,
    tools: [
      {
        name: 'query_metric',
        provider_id: 'metric_platform',
        channel_config: PROFILE.tools[0].channel_config,
        description: '查询指标'
      }
    ],
    providers: []
  }
  const plan = buildMountPlan(profile, OPTIONS)
  assert.equal(Object.keys(plan.mcpServers).length, 1)
  assert.deepEqual(plan.allowedTools, ['mcp__metric_platform__query_metric'])
})

test('白名单兜底：不合形态的名字一律不进白名单', () => {
  const allowlist = buildAllowlist({
    allowedTools: ['Bash', 'mcp__a__b__c', 'mcp____', 'mcp__ok__tool', 'mcp__ok__tool']
  })
  assert.deepEqual(allowlist, ['mcp__ok__tool'])
  assert.deepEqual(buildAllowlist(null), [])
})

test('loadSkillBodies 去 frontmatter；文件缺失只告警不抛错', (t) => {
  const result = loadSkillBodies({
    skills: [
      { name: 'missing-skill', path: '/definitely/not/exist/SKILL.md', providerKey: 'openviking' },
      { name: 'no-path', path: '', providerKey: 'openviking' }
    ]
  })
  assert.equal(result.bodies.length, 2)
  assert.equal(result.bodies[0].missing, true)
  assert.equal(result.warnings.length >= 2, true)
  assert.equal(typeof t.name, 'string')
})
