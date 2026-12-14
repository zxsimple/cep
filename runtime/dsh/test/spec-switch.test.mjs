/**
 * 换 Spec 后 agent 可见工具集随之变化的验收测试（W5 出口条件）。
 *
 * 【为什么这条必须用真实服务验证】
 * V3.2 的核心主张是「上下文是资产、agent 是执行者」：场景知识不预先塞进提示词，
 * 而是由 Spec 声明需要哪些用途的能力，CEP 据此下发工具清单，agent 在需要时按需
 * 取数。若换了 Spec（换了场景）而 agent 看到的工具集不变，就说明上下文并没有真的
 * 控制运行时行为，整个平台主张不成立。桩服务只能证明「插件读懂了给定的 bundle」，
 * 证明不了「CEP 真的按 Spec 产出不同的工具清单」，因此这里起真实 CEP 服务，
 * 只把配置目录换成一份「有两个场景」的临时副本。
 *
 * 【为什么不改仓库里的 config】
 * 仓库的 config 目录被快照测试与 validate 计数引用；往里面加场景会打破既有快照与
 * 校验计数。因此这里先用 fs.cpSync 把 config 复制到临时目录，只在副本里新增
 * complaint-analysis 场景，服务只读这份副本。
 *
 * 【两个场景的工具集差异从哪来】
 * complaint-analysis 的 sources 故意不含 ontology，rendering.tools 故意不含
 * business_semantics；于是按工具目录映射，它的工具清单只有 query_metric 与
 * search_kb 两个，而 timeliness-analysis 有三个（多了 query_ontology）。
 *
 * 【覆盖】
 *   1. timeliness-analysis 挂载后注册三个工具；
 *   2. complaint-analysis 挂载后只注册两个工具，且不含 query_ontology；
 *   3. 两次挂载的工具名集合不相等，差集恰为 query_ontology（本验收的核心断言）；
 *   4. 稳定段的段名与数量来自 Spec 的 rendering.stable，文案来自提示词目录
 *      （提示词目录全局共用，故不强求两场景文案不同，只验证可追溯性）。
 *
 * 运行：node --test test/spec-switch.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

/** runtime 包根目录（本文件位于 runtime/test 下）。 */
const RUNTIME_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 仓库根目录。目录改成 runtime/dsh 之后多了一层，要退两级。 */
const REPO_ROOT = dirname(dirname(RUNTIME_ROOT))

/** 仓库配置目录：只作为复制源，绝不写入。 */
const CONFIG_SOURCE = join(REPO_ROOT, 'config')

/** CEP 服务目录：uvicorn 的 cwd，保证能 import cep 包。 */
const SERVICE_DIR = join(REPO_ROOT, 'service')

/** 服务虚拟环境解释器：用系统 python 会缺 fastapi 与 uvicorn。 */
const PYTHON = join(SERVICE_DIR, '.venv', 'bin', 'python')

/** 端口探测区间：uvicorn 需要显式端口，因此在这个区间里找空闲端口。 */
const PORT_RANGE_START = 8031

/** 端口探测区间上界。 */
const PORT_RANGE_END = 8099

/** 最多尝试几个端口：被占用或被别的进程抢占时顺延下一个。 */
const MAX_PORT_ATTEMPTS = 8

/** 服务就绪的最长等待时间（毫秒）。 */
const READY_TIMEOUT_MS = 20000

/** 就绪轮询间隔（毫秒）。 */
const READY_POLL_INTERVAL_MS = 250

/** 停止子进程时先 SIGTERM 等待的时间（毫秒），超时后 SIGKILL。 */
const GRACEFUL_STOP_MS = 5000

/** 子进程日志保留的尾部字符数：失败时贴出来，避免只看到一句「没起来」。 */
const LOG_TAIL_CHARS = 8000

/** 两个场景名：显式 sceneHint 走 L1 用户显式选择，不做关键词推断。 */
const TIMELINESS_SCENE = 'timeliness-analysis'
const COMPLAINT_SCENE = 'complaint-analysis'

/** timeliness 的完整 scope 集合。 */
const TIMELINESS_SCOPES = ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb']

/** complaint 的 scope 集合：故意去掉 ontology:read:logistics。 */
const COMPLAINT_SCOPES = ['metric:read:sc', 'rag:read:kb']

/** 请求主体：写进 X-CEP-Principal。 */
const PRINCIPAL = 'sub:u-it@sf'

/** 期望的工具名集合（升序，便于直接 deepEqual）。 */
const TIMELINESS_TOOLS = ['query_metric', 'query_ontology', 'search_kb']
const COMPLAINT_TOOLS = ['query_metric', 'search_kb']

/** complaint 场景 Profile：照 timeliness 的结构改 name、owner 与 scene。 */
const COMPLAINT_PROFILE_LINES = [
  'apiVersion: cep/v3',
  'kind: ContextProfile',
  '',
  'metadata:',
  '  name: complaint-analysis',
  '  owner: 客诉分析组',
  '  scene: 客诉集中投诉的根因分析',
  '  description: 客诉集中投诉根因分析的上下文资产包',
  '  status: published',
  '',
  'agents:',
  '  - complaint_agent',
  '  - weekly_ops_report_agent',
  '  - complaint_alert_agent',
  '',
  'versions:',
  '  - version: 1.0.0',
  '    status: published',
  '    file: v1.0.0.yaml',
  '',
  'default_version: 1.0.0',
  ''
]

/**
 * complaint 场景 Spec v1.0.0。
 *
 * 三处刻意与 timeliness 不同，构成本次验收的全部差异来源：
 *   1. sources 不含 ontology（业务语义的重要来源被整条移除）；
 *   2. rendering.tools 不含 business_semantics（场景意图里没有业务语义能力）；
 *   3. stable 依然只声明 role_and_constraints（提示词目录全局共用，文案不变）。
 */
const COMPLAINT_SPEC_LINES = [
  'apiVersion: cep/v3',
  'kind: ContextSpec',
  '',
  'metadata:',
  '  name: complaint-analysis',
  '  version: 1.0.0',
  '  owner: 客诉分析组',
  '  status: published',
  '  effective_from: 2026-11-01',
  '  effective_to: null',
  '',
  'spec:',
  '  context:',
  '    budget:',
  '      max_input: 12000',
  '      output_reserve: 3000',
  '      degrade_order: [optional_memory, important_case_summary]',
  '',
  '    sources:',
  '      - provider: metric_platform',
  '        purpose: metric_definitions',
  '        criticality: critical',
  '        timeout_ms: 3000',
  '      - provider: rag',
  '        purpose: historical_cases_and_sop',
  '        criticality: important',
  '        timeout_ms: 4000',
  '',
  '    policy:',
  '      authorization: required',
  '      sensitivity: inherit_source',
  '      criticality_on_missing: fail_closed',
  '      require_provenance: true',
  '      untrusted_content_as_instruction: false',
  '',
  '    memory:',
  '      recall_enabled: true',
  '      capture_enabled: true',
  '      commit_requires_review: true',
  '',
  '  rendering:',
  '    stable: [role_and_constraints]',
  '    turn: [task_context]',
  '    tools: [metric_definitions, historical_cases_and_sop]',
  '    on_demand:',
  '      enabled: true',
  '      mcp_profile: read_only',
  ''
]

/**
 * 临时 launcher 模块。
 *
 * 不能用 uvicorn 的 --factory 直接调 create_app：工厂不带参数时会把配置目录推导回
 * 仓库的 config。这里用一个只做一件事的模块，把 CEP_CONFIG_DIR 显式传给工厂，
 * 保证服务喂的是那份临时副本。
 */
const LAUNCHER_SOURCE = [
  'from cep.api.app import create_app',
  'import os',
  '',
  "app = create_app(config_dir=os.environ['CEP_CONFIG_DIR'])",
  ''
].join('\n')

/** 受支持的 JSON Schema 关键字（取自 dsh-tools 的强制子集）。 */
const CONSTRAINT_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title'
])

/** 临时根目录：其下有 config（副本）与 launcher.py。 */
let tempRoot = null

/** 临时配置目录。 */
let tempConfigDir = null

/** 服务子进程。 */
let serviceChild = null

/** 当前尝试启动的子进程：启动失败时由调用方清理。 */
let startingChild = null

/** 实际使用的端口。 */
let servicePort = null

/** 服务根地址。 */
let baseUrl = null

/** 子进程日志尾部：失败时贴出来。 */
let childLog = ''

/** 本次启动过程中每个端口的失败原因。 */
const attemptErrors = []

/**
 * 记录子进程输出。
 * @param {string} text 追加文本。
 * @returns {void}
 */
function appendChildLog(text) {
  childLog += text
  if (childLog.length > LOG_TAIL_CHARS) childLog = childLog.slice(-LOG_TAIL_CHARS)
}

/** 睡眠若干毫秒。 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 判断端口在 127.0.0.1 上是否空闲。
 *
 * 只把 EADDRINUSE 当占用：其它错误（例如权限）交给真正的 spawn 去暴露，
 * 在这一层把「没权限」当成「被占用」只会让人误去查别处的端口冲突。
 * @param {number} port 候选端口。
 * @returns {Promise<boolean>} 是否空闲。
 */
function isPortFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer()
    probe.once('error', error => {
      try {
        probe.close()
      } catch {
        // 未监听时 close 会抛，这里忽略：端口占用已由 error 判定。
      }
      resolve(!(error instanceof Error && error.code === 'EADDRINUSE'))
    })
    probe.once('listening', () => {
      probe.close(() => resolve(true))
    })
    probe.listen(port, '127.0.0.1')
  })
}

/**
 * 等待子进程退出。
 * @param {object} child 子进程。
 * @param {number} timeoutMs 最长等待毫秒数。
 * @returns {Promise<boolean>} 是否已退出。
 */
function waitExit(child, timeoutMs) {
  if (child === null || child === undefined) return Promise.resolve(true)
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

/**
 * 停止子进程：先 SIGTERM，超时再 SIGKILL。
 * @param {object} child 子进程；null 时直接返回。
 * @returns {Promise<void>} 停止完成。
 */
async function stopChild(child) {
  if (child === null || child === undefined) return
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const exited = await waitExit(child, GRACEFUL_STOP_MS)
  if (exited) return
  child.kill('SIGKILL')
  await waitExit(child, 2000)
}

/**
 * 轮询健康检查，直到服务就绪或子进程提前退出。
 * @param {object} child 服务子进程。
 * @param {string} base 服务根地址。
 * @returns {Promise<object>} healthz 响应体。
 */
async function waitForReady(child, base) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('CEP 子进程提前退出（退出码 ' + String(child.exitCode) + '）：' + childLog)
    }
    try {
      const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1500) })
      if (response.ok) {
        const payload = await response.json()
        if (payload !== null && typeof payload === 'object' && payload.status === 'ok') return payload
      }
    } catch {
      // 服务还没起来：连接被拒或超时都属正常，继续轮询。
    }
    await sleep(READY_POLL_INTERVAL_MS)
  }
  throw new Error('CEP 服务在 ' + String(READY_TIMEOUT_MS) + ' 毫秒内未就绪：' + childLog)
}

/**
 * 在指定端口上尝试启动服务并等待就绪。
 * @param {number} port 端口。
 * @returns {Promise<object>} healthz 响应体。
 */
async function attemptStart(port) {
  const base = 'http://127.0.0.1:' + String(port)
  const child = spawn(
    PYTHON,
    ['-m', 'uvicorn', 'launcher:app', '--port', String(port), '--app-dir', tempRoot],
    {
      cwd: SERVICE_DIR,
      env: { ...process.env, CEP_CONFIG_DIR: tempConfigDir },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  startingChild = child
  child.stdout.on('data', chunk => appendChildLog(chunk.toString('utf8')))
  child.stderr.on('data', chunk => appendChildLog(chunk.toString('utf8')))

  return waitForReady(child, base)
}

/**
 * 启动真实 CEP 服务：从端口区间里找空闲端口，逐个尝试直到就绪。
 * @returns {Promise<object>} healthz 响应体。
 */
async function startService() {
  for (let index = 0; index < MAX_PORT_ATTEMPTS; index += 1) {
    const port = PORT_RANGE_START + index
    if (port > PORT_RANGE_END) break
    if (!(await isPortFree(port))) {
      console.log('[spec-switch] 端口 ' + String(port) + ' 已被占用，改试下一个。')
      continue
    }
    try {
      const payload = await attemptStart(port)
      servicePort = port
      baseUrl = 'http://127.0.0.1:' + String(port)
      serviceChild = startingChild
      startingChild = null
      console.log('[spec-switch] 临时 CEP 服务已就绪：' + baseUrl + '（端口 ' + String(port) + '）')
      return payload
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      attemptErrors.push('端口 ' + String(port) + '：' + reason)
      await stopChild(startingChild)
      startingChild = null
      console.log('[spec-switch] 端口 ' + String(port) + ' 启动失败，改试下一个。')
    }
  }
  throw new Error('无法启动临时 CEP 服务：' + attemptErrors.join('；'))
}

/**
 * 在临时配置副本里新增 complaint-analysis 场景。
 * @returns {void}
 */
function writeComplaintScene() {
  const sceneDir = join(tempConfigDir, 'specs', COMPLAINT_SCENE)
  mkdirSync(sceneDir, { recursive: true })
  writeFileSync(join(sceneDir, 'profile.yaml'), COMPLAINT_PROFILE_LINES.join('\n'), 'utf8')
  writeFileSync(join(sceneDir, 'v1.0.0.yaml'), COMPLAINT_SPEC_LINES.join('\n'), 'utf8')
}

/**
 * 校验一个 schema 只用了受支持子集，且 required 都在 properties 里。
 * @param {unknown} schema 待校验 schema。
 * @param {string} path 报错用的路径前缀。
 * @returns {void}
 */
function assertSupportedSchema(schema, path) {
  assert.equal(typeof schema, 'object', path + ' 必须是对象')
  assert.notEqual(schema, null, path + ' 不能是 null')

  for (const key of Object.keys(schema)) {
    assert.ok(CONSTRAINT_KEYWORDS.has(key), path + ' 出现不受支持的关键字 ' + key)
  }

  if (schema.type === 'object') {
    const properties = schema.properties === undefined ? {} : schema.properties
    assert.equal(typeof properties, 'object', path + '.properties 必须是对象')
    for (const [key, child] of Object.entries(properties)) {
      assertSupportedSchema(child, path + '.properties.' + key)
    }
    if (schema.required !== undefined) {
      assert.ok(Array.isArray(schema.required), path + '.required 必须是数组')
      for (const key of schema.required) {
        assert.equal(typeof key, 'string', path + '.required 只能含字符串')
        assert.ok(Object.hasOwn(properties, key), path + '.required 指向了未声明的 ' + key)
      }
    }
    if (schema.additionalProperties !== undefined) {
      assert.equal(typeof schema.additionalProperties, 'boolean', path + '.additionalProperties 必须是布尔值')
    }
  }
}

/**
 * 造一个严格的 ctx 桩：非法输入直接断言失败，不做「什么都能塞」的松桩。
 *
 * 校验口径照 cep-context.test.mjs 的桩：systemPrompt.section 的 order 必须是有限数，
 * tools.register 必须声明 name、description、execute 与 output.render，且 schema
 * 属于受支持子集，tools.restrict 只认全局工具名。松桩会把「插件传错了」测成通过，
 * 而这里恰好要证明插件确实按 CEP 下发的名称注册工具。
 * @returns {object} ctx 桩与记录容器。
 */
function createCtxStub() {
  const sections = []
  const registrations = new Map()
  const restrictCalls = []
  const listeners = new Map()

  const globalNames = new Set()

  const toolsService = {
    /**
     * 模拟 ToolsService.register 的硬性校验。
     * @param {object} definition 工具定义。
     * @returns {void}
     */
    register(definition) {
      assert.equal(typeof definition, 'object', 'register 需要对象')
      assert.equal(typeof definition.name, 'string', 'name 必须是字符串')
      assert.notEqual(definition.name, '', 'name 不能为空')
      assert.notEqual(definition.name, 'run_code', 'run_code 是保留名')
      assert.equal(typeof definition.description, 'string', 'description 必须是字符串')
      assert.equal(typeof definition.execute, 'function', 'execute 必须是函数')
      assert.notEqual(definition.output, undefined, 'register 必须声明 output')
      assert.equal(typeof definition.output.render, 'function', 'output.render 必须是函数')
      assertSupportedSchema(definition.output.schema, definition.name + '.output.schema')
      assertSupportedSchema(definition.parameters, definition.name + '.parameters')

      assert.ok(!registrations.has(definition.name), '同名工具不能重复注册：' + definition.name)
      registrations.set(definition.name, definition)
      globalNames.add(definition.name)
    },
    /**
     * 模拟 ToolsService.restrict：只认全局工具名。
     * @param {object} filter 限制过滤器。
     * @returns {void}
     */
    restrict(filter) {
      assert.notEqual(filter, undefined, 'restrict 需要过滤器')
      const allow = filter.allow
      assert.ok(allow !== undefined, 'restrict 必须给出 allow')
      assert.ok(Array.isArray(allow), 'allow 必须是数组')
      const unknown = allow.filter(name => !globalNames.has(name))
      assert.deepEqual(unknown, [], 'restrict 只能引用全局工具名')
      restrictCalls.push([...allow])
    }
  }

  const ctx = {
    systemPrompt: {
      /**
       * 模拟 SystemPromptService.section 的校验。
       * @param {object} section 段定义。
       * @returns {void}
       */
      section(section) {
        assert.ok(Number.isFinite(section.order), 'section.order 必须是有限数')
        assert.equal(typeof section.name, 'string', 'section.name 必须是字符串')
        assert.notEqual(section.name, '', 'section.name 不能为空')
        assert.equal(typeof section.text, 'string', 'section.text 必须是字符串')
        sections.push({ ...section })
      }
    },
    tools: toolsService,
    /**
     * 收集事件监听。
     * @param {string} event 事件名。
     * @param {Function} handler 处理器。
     * @param {object} options 选项。
     * @returns {void}
     */
    on(event, handler, options) {
      const entry = { handler, options }
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(entry)
    }
  }

  return { ctx, sections, registrations, restrictCalls, listeners }
}

/**
 * 取出指定事件的处理器。
 * @param {object} stub createCtxStub 的结果。
 * @param {string} event 事件名。
 * @returns {Function} 处理器。
 */
function handlerOf(stub, event) {
  const entries = stub.listeners.get(event)
  assert.notEqual(entries, undefined, '未注册 ' + event)
  assert.equal(entries.length, 1, event + ' 应只注册一个处理器')
  return entries[0].handler
}

/**
 * 用一个新桩挂载插件，并模拟 DSH 内核创建 agent 时的白名单施加。
 *
 * 两步都要做：全局注册决定「有什么工具」，agent/created 的 restrict 决定
 * 「这个 agent 实际能看到什么」。验收口径是后者，所以两者都记录、都断言。
 * @param {string} sceneName 显式场景名。
 * @param {string[]} scopes 能力域 scope 列表。
 * @returns {Promise<object>} 注册名、白名单与稳定段。
 */
async function mountScene(sceneName, scopes) {
  const stub = createCtxStub()
  await apply(stub.ctx, {
    cepBaseUrl: baseUrl,
    principal: PRINCIPAL,
    scopes,
    sceneHint: sceneName,
    agentId: 'it-agent',
    failOpen: false
  })

  const onCreated = handlerOf(stub, 'agent/created')
  const agent = { session: { id: 'sess-' + sceneName }, ctx: { tools: stub.ctx.tools } }
  await onCreated({ agent, source: 'startup' })

  assert.equal(stub.restrictCalls.length, 1, '每个 agent 应恰好施加一次工具白名单')
  return {
    registered: [...stub.registrations.keys()],
    allow: stub.restrictCalls[0],
    sections: stub.sections.map(section => ({ ...section }))
  }
}

/**
 * 从 Spec 文件里取出 rendering.stable 声明的段名列表。
 *
 * Spec 是这一段事实的唯一来源，因此断言必须读文件而不是在测试里再抄一遍常量：
 * 抄一遍的断言只能证明「插件等于我的副本」，证明不了「插件等于 Spec」。
 * @param {string} specPath Spec 文件路径。
 * @returns {string[]} 段名列表。
 */
function stableSectionsFromSpec(specPath) {
  const text = readFileSync(specPath, 'utf8')
  const matched = text.match(/^\s*stable:\s*\[([^\]]*)\]\s*$/m)
  assert.notEqual(matched, null, specPath + ' 未找到 rendering.stable 的内联声明')
  return matched[1]
    .split(',')
    .map(item => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter(item => item !== '')
}

/**
 * 从提示词目录里取出某个段名的正文。
 *
 * 只做本测试需要的极小子集解析：找到段名行，再取其 content 块（YAML 的 | 字面量），
 * 按内容块的最小缩进去掉前缀缩进。引入 YAML 解析库只为读两个字段不值得。
 * @param {string} promptPath prompts/stable.yaml 路径。
 * @param {string} sectionName 段名。
 * @returns {string} 段正文（保留原有换行，去掉尾部空白）。
 */
function promptSectionContent(promptPath, sectionName) {
  const lines = readFileSync(promptPath, 'utf8').split('\n')
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerPattern = new RegExp('^\\s+' + escaped + ':\\s*$')

  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (headerPattern.test(lines[index])) {
      start = index
      break
    }
  }
  assert.notEqual(start, -1, promptPath + ' 未找到段 ' + sectionName)

  let contentStart = -1
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s+content:\s*\|\s*$/.test(lines[index])) {
      contentStart = index + 1
      break
    }
    if (/^\s{0,2}\S/.test(lines[index])) break
  }
  assert.notEqual(contentStart, -1, promptPath + ' 段 ' + sectionName + ' 未声明 content 字面量')

  const block = []
  for (let index = contentStart; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') {
      block.push('')
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent < 6) break
    block.push(line.slice(6))
  }

  return block.join('\n').trim()
}

before(async () => {
  // ① 复制配置：只动副本，仓库里的 config 保持原样（快照与 validate 计数不受影响）。
  tempRoot = mkdtempSync(join(tmpdir(), 'cep-spec-switch-'))
  tempConfigDir = join(tempRoot, 'config')
  cpSync(CONFIG_SOURCE, tempConfigDir, { recursive: true })

  // ② 在副本里新增第二个场景：sources 与 rendering.tools 都故意不含业务语义。
  writeComplaintScene()

  // ③ 写临时 launcher：把临时配置目录显式传给工厂。
  writeFileSync(join(tempRoot, 'launcher.py'), LAUNCHER_SOURCE, 'utf8')

  // ④ 起真实服务：端口冲突时顺延下一个，超时则带着 stderr 尾部失败。
  const health = await startService()

  // 装配自检：两个场景都在，说明吃的确实是那份临时副本。
  // 用 contains 而不是整表相等：仓库将来新增场景时，这条自检不该跟着失败。
  for (const scene of [TIMELINESS_SCENE, COMPLAINT_SCENE]) {
    assert.ok(
      health.profiles.includes(scene),
      '临时配置应装载场景 ' + scene + '，实际：' + JSON.stringify(health.profiles)
    )
  }
  assert.equal(
    health.specs_loaded,
    health.profiles.length,
    '每个场景各一个已发布版本，Spec 版本数应与场景数一致'
  )
})

after(async () => {
  await stopChild(serviceChild)
  serviceChild = null
  await stopChild(startingChild)
  startingChild = null

  if (servicePort !== null) {
    const leftover = await isPortFree(servicePort)
    if (!leftover) console.error('[spec-switch] 端口 ' + String(servicePort) + ' 仍被占用，请人工检查。')
  }

  if (tempRoot !== null) {
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch (error) {
      console.error('[spec-switch] 清理临时目录失败：' + String(error))
    }
    tempRoot = null
  }
})

test('test_timeliness_registers_three_tools', async () => {
  const mounted = await mountScene(TIMELINESS_SCENE, TIMELINESS_SCOPES)

  assert.deepEqual(
    [...mounted.registered].sort(),
    TIMELINESS_TOOLS,
    'timeliness-analysis 应注册 指标、业务语义、知识库 三个工具'
  )
  assert.deepEqual(
    [...mounted.allow].sort(),
    TIMELINESS_TOOLS,
    'agent 可见工具集应等于已注册的 CEP 工具'
  )
})

test('test_complaint_registers_two_tools', async () => {
  const mounted = await mountScene(COMPLAINT_SCENE, COMPLAINT_SCOPES)

  assert.deepEqual(
    [...mounted.registered].sort(),
    COMPLAINT_TOOLS,
    'complaint-analysis 的 Spec 不含业务语义来源，只应注册 指标 与 知识库 两个工具'
  )
  assert.deepEqual([...mounted.allow].sort(), COMPLAINT_TOOLS, 'agent 可见工具集应随之只剩两个')
  assert.ok(
    !mounted.registered.includes('query_ontology'),
    'complaint-analysis 不得注册 query_ontology：它的 sources 与 rendering.tools 都没声明业务语义'
  )
  assert.ok(!mounted.allow.includes('query_ontology'), 'complaint-analysis 的 agent 看不到 query_ontology')
})

test('test_tool_set_differs_between_specs', async () => {
  // 本验收的核心断言：同一份服务、同一个主体、同一个运行时插件，只换 Spec，
  // agent 可见工具集就必须变。若这条不成立，说明上下文没有真的控制运行时行为，
  // 那么「上下文是资产、agent 是执行者」只是文档主张，平台能力不成立。
  const timeliness = await mountScene(TIMELINESS_SCENE, TIMELINESS_SCOPES)
  const complaint = await mountScene(COMPLAINT_SCENE, COMPLAINT_SCOPES)

  const timelinessSet = [...timeliness.registered].sort()
  const complaintSet = [...complaint.registered].sort()

  assert.notDeepEqual(timelinessSet, complaintSet, '换 Spec 后工具名集合必须不同')

  const onlyInTimeliness = timelinessSet.filter(name => !complaintSet.includes(name))
  const onlyInComplaint = complaintSet.filter(name => !timelinessSet.includes(name))

  assert.deepEqual(onlyInTimeliness, ['query_ontology'], '两个场景的差集应恰为业务语义工具')
  assert.deepEqual(onlyInComplaint, [], 'complaint-analysis 不应多出 timeliness 没有的工具')

  // 白名单是 agent 真正的可见边界，因此同一条差异必须在白名单上再验一次。
  assert.notDeepEqual([...timeliness.allow].sort(), [...complaint.allow].sort(), '两次挂载施加的白名单必须不同')
  assert.deepEqual(
    [...timeliness.allow].sort().filter(name => !complaint.allow.includes(name)),
    ['query_ontology'],
    '白名单差集同样应恰为 query_ontology'
  )
})

test('test_stable_sections_come_from_spec', async () => {
  // 稳定段的可追溯性：段名与数量必须等于 Spec 的 rendering.stable 声明，
  // 正文必须等于提示词目录里同名的内容。
  //
  // 这里不断言两场景文案不同：prompts/stable.yaml 是全局共用的一份资产，
  // 两个 Spec 都只声明 role_and_constraints，文案必然相同。强求不同只能靠
  // 给副本另造提示词来制造差异，那验证的是测试自己的布置，不是平台行为。
  const promptPath = join(tempConfigDir, 'prompts', 'stable.yaml')

  const timeliness = await mountScene(TIMELINESS_SCENE, TIMELINESS_SCOPES)
  const complaint = await mountScene(COMPLAINT_SCENE, COMPLAINT_SCOPES)

  const cases = [
    {
      scene: TIMELINESS_SCENE,
      mounted: timeliness,
      specPath: join(tempConfigDir, 'specs', TIMELINESS_SCENE, 'v1.0.0.yaml')
    },
    {
      scene: COMPLAINT_SCENE,
      mounted: complaint,
      specPath: join(tempConfigDir, 'specs', COMPLAINT_SCENE, 'v1.0.0.yaml')
    }
  ]

  for (const item of cases) {
    const declared = stableSectionsFromSpec(item.specPath)
    const registered = item.mounted.sections.map(section => section.name)

    // Skill 通道的来源（channel=skill 的 Provider）会在挂载期把正文补进稳定段，
    // 段名带固定的 context:skill: 前缀。它不是 Spec 的 rendering.stable 声明的，
    // 而是 Provider 的接入形态决定的，因此断言要分两部分：
    // ① Spec 声明的段必须原样、按序出现在最前；
    // ② 任何额外的段都必须带那个前缀——不允许出现来路不明的稳定段。
    const declaredPart = registered.slice(0, declared.length)
    const extraPart = registered.slice(declared.length)

    assert.deepEqual(
      declaredPart,
      declared,
      item.scene + ' 的稳定段名与数量应来自 Spec 的 rendering.stable'
    )
    for (const name of extraPart) {
      assert.ok(
        name.startsWith('context:skill:'),
        item.scene + ' 出现了 Spec 未声明、且不是 Skill 注入的稳定段：' + name
      )
    }

    for (const section of item.mounted.sections) {
      // Skill 段的正文来自 Provider 声明的 SKILL.md，不属于提示词目录。
      if (section.name.startsWith('context:skill:')) {
        assert.ok(section.text.trim().length > 0, 'Skill 段正文不应为空')
        assert.ok(Number.isFinite(section.order), '稳定段必须带有限排序值')
        continue
      }
      const expectedText = promptSectionContent(promptPath, section.name)
      assert.equal(
        section.text.trim(),
        expectedText,
        item.scene + ' 的稳定段正文应来自提示词目录的 ' + section.name
      )
      assert.ok(Number.isFinite(section.order), '稳定段必须带有限排序值')
    }
  }
})
