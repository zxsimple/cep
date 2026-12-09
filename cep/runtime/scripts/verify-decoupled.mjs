#!/usr/bin/env node
/**
 * 解耦验收脚本：用真实 CEP 服务证明两件事，并把证据打出来。
 *
 *   A. 一轮完整对话对 CEP 的请求数为 0（挂载期那一次 Profile 请求除外）；
 *   B. CEP 停掉之后，只要本地有缓存 Profile，运行时照样能挂载并工作。
 *
 * 【为什么用「服务端访问日志」做证据】
 * 在运行时侧数请求，数的是「我自己以为发了多少」；看服务端访问日志，数的是
 * 「服务端实际收到多少」。后者才是解耦的判据——万一某条路径偷偷回源，日志里
 * 会多出一行，而运行时侧的自计数可能压根没记。
 *
 * 【这一轮为什么还要允许 2 次请求】
 * 模型调用工具取数时必须带 capability token 并直连 Provider，那是设计内的两次
 * 往返（POST /v1/capability-tokens 与 POST /v1/providers/{id}/read），属于
 * 「取数」而不是「每轮问上下文」。脚本把这两类请求分开计数，避免把「解耦」误
 * 说成「零网络」。账本回传同理，是第三条通道。
 *
 * 用法：
 *   node runtime/scripts/verify-decoupled.mjs
 *   CEP_VERIFY_PORT=8021 node runtime/scripts/verify-decoupled.mjs
 *
 * 退出码：全部断言通过为 0，否则为 1。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

/** 本文件位于 <runtime>/scripts，故运行时包根在上一级、代码根在再上一级。 */
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const RUNTIME_ROOT = resolve(SCRIPTS_DIR, '..')
const REPO_ROOT = resolve(RUNTIME_ROOT, '..')
const SERVICE_DIR = join(REPO_ROOT, 'service')
const PYTHON = join(SERVICE_DIR, '.venv', 'bin', 'python')

/** 演示专用端口：不与开发用的 8010 抢；被占用时自动顺延（见 pickPort）。 */
const PREFERRED_PORT = Number(process.env.CEP_VERIFY_PORT === undefined ? '8021' : process.env.CEP_VERIFY_PORT)

/** 实际使用的端口与基地址，在 pickPort 里定下来。 */
const endpoint = { port: PREFERRED_PORT, baseUrl: 'http://127.0.0.1:' + String(PREFERRED_PORT) }

/** 服务就绪等待上限。 */
const READY_TIMEOUT_MS = 25000

/** 访问日志行格式：INFO: 127.0.0.1:port - "GET /path HTTP/1.1" 200 OK。 */
const ACCESS_LOG_PATTERN = /"(GET|POST|PUT|DELETE) (\S+) HTTP\/[\d.]+" (\d{3})/

/** 不计入配额的健康检查路径（就绪探针会反复打它）。 */
const IGNORED_PATHS = ['/healthz']

/** 服务子进程与其输出缓冲。 */
const service = { child: null, output: '' }

/** 断言失败收集器：跑完全部演示再统一判失败，便于一次看全证据。 */
const failures = []

/**
 * 打印一行带前缀的输出。
 * @param {string} text 正文。
 * @returns {void}
 */
function say(text) {
  process.stdout.write('[verify] ' + text + '\n')
}

/**
 * 记录一条断言结果。
 * @param {boolean} ok 是否通过。
 * @param {string} label 断言说明。
 * @param {string} detail 证据。
 * @returns {void}
 */
function check(ok, label, detail) {
  say((ok ? 'PASS ' : 'FAIL ') + label + (detail === '' ? '' : '｜' + detail))
  if (!ok) failures.push(label)
}

/**
 * 从服务输出里解析出全部已完成的请求。
 * @returns {{method: string, path: string, status: string}[]} 请求列表。
 */
function requests() {
  const list = []
  for (const line of service.output.split('\n')) {
    const matched = ACCESS_LOG_PATTERN.exec(line)
    if (matched === null) continue
    list.push({ method: matched[1], path: matched[2], status: matched[3] })
  }
  return list
}

/**
 * 业务请求：剔除健康检查探针。
 *
 * 就绪探针与运维监控会反复打 /healthz，把它算进「对话回源次数」只会得到一个
 * 永远不为 0 的数字，反而掩盖真正要看的那条边界。
 * @returns {{method: string, path: string, status: string}[]} 业务请求列表。
 */
function businessRequests() {
  return requests().filter((item) => !IGNORED_PATHS.includes(item.path))
}

/**
 * 读真实 Profile 里某个工具声明的取数通道。
 *
 * 【为什么这一点必须从 Profile 现读，不能写死】
 * 本轮改造后「取数怎么接」由 Profile 下发：channel=mcp/cli 时运行时直连 Provider
 * （对 CEP 零请求），channel=http 或未声明时才走「签发凭证 + POST
 * /v1/providers/{id}/read」（两次请求）。两种形态都是正确的，脚本若把某一种写死，
 * 换一份 Profile 就会把正确实现判成失败。
 *
 * 这次请求本身也算业务请求，因此调用方必须在取 beforeTool 计数之前调用它。
 * @param {string} toolName 工具名。
 * @returns {Promise<string>} 通道名（缺省为 http）。
 */
async function readToolChannel(toolName) {
  const response = await fetch(endpoint.baseUrl + '/v1/profiles/timeliness-analysis', {
    headers: {
      'X-CEP-Principal': 'sub:u-cep-runtime@sf',
      'X-CEP-Scopes': 'metric:read:sc,ontology:read:logistics,rag:read:kb'
    }
  })
  if (!response.ok) return 'http'
  const profile = await response.json()
  const tools = Array.isArray(profile.tools) ? profile.tools : []
  const tool = tools.find((item) => item !== null && typeof item === 'object' && item.name === toolName)
  if (tool === undefined || typeof tool.channel !== 'string' || tool.channel.trim() === '') return 'http'
  return tool.channel.trim().toLowerCase()
}

/**
 * 等到服务端访问日志里出现满足条件的请求（或超时）。
 *
 * 为什么要等：访问日志是服务端在应答之后才写的一行，客户端拿到响应时它可能
 * 还在缓冲区里。直接读会偶发「明明发了却数不到」，这种抖动会让人误判成实现
 * 少了请求。
 * @param {(list: object[]) => boolean} predicate 判定函数。
 * @param {number} timeoutMs 上限毫秒。
 * @returns {Promise<boolean>} 是否在超时前满足。
 */
async function waitForLog(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate(businessRequests())) return true
    if (Date.now() >= deadline) return false
    await new Promise((done) => setTimeout(done, 100))
  }
}

/**
 * 打印服务端收到的全部请求（证据本体）。
 * @param {string} title 标题。
 * @returns {void}
 */
function dumpRequests(title) {
  const list = businessRequests()
  say(title + '（服务端访问日志共 ' + String(list.length) + ' 条）：')
  if (list.length === 0) {
    say('  （空）')
    return
  }
  for (const item of list) {
    say('  ' + item.method + ' ' + item.path + ' -> ' + item.status)
  }
}

/**
 * 选一个可用端口：优先用期望端口，被占用则在 8030 到 8099 之间顺延。
 *
 * 为什么不用固定端口：这台机器上并行跑着好几个 CEP 实例（开发用 8010、
 * 各 agent 自测用的临时端口），写死端口会让演示随机失败，而且是那种
 * 「看起来像代码坏了」的失败。
 * @returns {Promise<void>} 选定结果写入 endpoint。
 */
async function pickPort() {
  const candidates = [PREFERRED_PORT]
  for (let port = 8030; port <= 8099; port += 1) {
    if (port !== PREFERRED_PORT) candidates.push(port)
  }
  for (const port of candidates) {
    const free = await isPortFree(port)
    if (!free) continue
    endpoint.port = port
    endpoint.baseUrl = 'http://127.0.0.1:' + String(port)
    return
  }
  throw new Error('8030 到 8099 之间没有空闲端口，无法启动演示服务')
}

/**
 * 判断端口是否空闲（能绑上就是空闲）。
 * @param {number} port 端口。
 * @returns {Promise<boolean>} 是否空闲。
 */
function isPortFree(port) {
  return new Promise((done) => {
    const server = createServer()
    server.once('error', () => done(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => done(true))
    })
  })
}

/**
 * 启动真实 CEP 服务并等到健康检查通过。
 * @returns {Promise<boolean>} 是否就绪。
 */
async function startService() {
  if (!existsSync(PYTHON)) {
    say('找不到服务虚拟环境解释器：' + PYTHON)
    return false
  }
  service.output = ''
  service.child = spawn(PYTHON, ['-m', 'uvicorn', 'cep.api.app:create_app', '--factory', '--port', String(endpoint.port)], {
    cwd: SERVICE_DIR,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  service.child.stdout.setEncoding('utf8')
  service.child.stderr.setEncoding('utf8')
  service.child.stdout.on('data', (chunk) => {
    service.output += chunk
  })
  service.child.stderr.on('data', (chunk) => {
    service.output += chunk
  })

  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint.baseUrl + '/healthz')
      if (response.ok) return true
    } catch {
      // 还没起来，继续等。
    }
    await new Promise((done) => setTimeout(done, 250))
  }
  return false
}

/**
 * 停掉服务子进程并等它真正退出。
 * @returns {Promise<void>} 退出完成。
 */
async function stopService() {
  if (service.child === null) return
  const child = service.child
  service.child = null
  await new Promise((done) => {
    child.once('exit', () => done())
    child.kill('SIGTERM')
    setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已经退出。
      }
      done()
    }, 5000)
  })
  await new Promise((done) => setTimeout(done, 300))
}

/**
 * 造一个够用的 ctx 桩（收段、注册工具、收监听）。
 * @returns {object} ctx 桩与记录容器。
 */
function createCtxStub() {
  const sections = []
  const registrations = new Map()
  const listeners = new Map()
  const effects = []

  const ctx = {
    systemPrompt: {
      section: (section) => sections.push({ ...section })
    },
    tools: {
      register: (definition) => registrations.set(definition.name, definition),
      restrict: () => {}
    },
    on: (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
    },
    effect: (factory) => effects.push(factory())
  }

  return { ctx, sections, registrations, listeners, effects }
}

/**
 * 挂载插件。
 * @param {object} stubObject ctx 桩。
 * @param {string} cepHome 隔离 home。
 * @returns {Promise<void>} 挂载完成。
 */
async function mount(stubObject, cepHome) {
  await apply(stubObject.ctx, {
    cepBaseUrl: endpoint.baseUrl,
    principal: 'sub:u-cep-runtime@sf',
    scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
    sceneHint: 'timeliness-analysis',
    agentId: 'cep_runtime_agent',
    failOpen: true,
    cepHome,
    // 账本单独手动触发，避免后台定时回传干扰「一轮 0 请求」的计数。
    manifestAutoFlush: false
  })
}

/**
 * 驱动一轮 pre-step，返回注入文本。
 * @param {object} stubObject ctx 桩。
 * @param {object} agent agent 桩。
 * @param {number} turn 回合号。
 * @param {string} text 用户原话。
 * @returns {Promise<string>} 注入文本。
 */
async function runTurn(stubObject, agent, turn, text) {
  const handler = stubObject.listeners.get('agent/pre-step')[0]
  const messages = [{ id: 'm' + String(turn), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }]
  const decided = await handler({ agent, turn, step: 1, signal: new AbortController().signal, messages }, async () => ({
    kind: 'enter',
    messages
  }))
  return decided.messages.length > 1 ? decided.messages[decided.messages.length - 1].content[0].text : ''
}

async function main() {
  await pickPort()
  say('真实联调开始：CEP 服务端口 ' + String(endpoint.port) + '，代码根 ' + REPO_ROOT)

  const ready = await startService()
  if (!ready) {
    say('CEP 服务未在 ' + String(READY_TIMEOUT_MS) + ' 毫秒内就绪，演示中止。服务输出尾部：')
    process.stdout.write(service.output.slice(-2000) + '\n')
    await stopService()
    process.exitCode = 1
    return
  }
  say('CEP 服务已就绪：' + endpoint.baseUrl)

  const home = mkdtempSync(join(tmpdir(), 'cep-decoupled-'))
  try {
    // ---- 阶段 A：挂载期只拉一次 Profile ----------------------------------
    say('')
    say('===== 阶段 A：挂载期（唯一允许回源的时刻）=====')
    const warm = createCtxStub()
    await mount(warm, home)
    await waitForLog((list) => list.some((item) => item.path === '/v1/profiles/timeliness-analysis'), 3000)
    const afterMount = businessRequests().length
    check(afterMount === 1, '挂载期对 CEP 的请求数恰为 1', '实际 ' + String(afterMount) + ' 条')
    check(
      businessRequests()[0] !== undefined && businessRequests()[0].path === '/v1/profiles/timeliness-analysis',
      '那一次请求是 GET /v1/profiles/timeliness-analysis',
      businessRequests()[0] === undefined ? '无' : businessRequests()[0].method + ' ' + businessRequests()[0].path
    )
    // 稳定段由两部分组成：Profile.stable_sections（角色约束）与 skill 通道正文
    // （行为指引）。后者是本轮新增的能力供给方式，属于追加而不是覆盖，因此这里
    // 断言「Profile 的段都在，Skill 段只增不改」，而不是把段数写死成 1。
    const skillSections = warm.sections.filter((item) => String(item.name).startsWith('context:skill:'))
    check(
      warm.sections.length === 1 + skillSections.length,
      '稳定段来自 Profile（skill 通道正文额外追加，不覆盖）',
      '段名 ' + warm.sections.map((item) => item.name).join(',')
    )
    check(warm.registrations.size === 3, '工具来自 Profile.tools', [...warm.registrations.keys()].join(','))
    dumpRequests('挂载后的请求清单')

    // ---- 阶段 B：三轮对话，0 次回源 --------------------------------------
    say('')
    say('===== 阶段 B：一轮完整对话（3 个回合）=====')
    const agent = { session: { id: 'sess-verify' }, ctx: { tools: {} } }
    const first = await runTurn(warm, agent, 1, '最近华南区域转运时效为什么下降？')
    const second = await runTurn(warm, agent, 2, '继续看看华南区域的干线具体情况')
    const third = await runTurn(warm, agent, 3, '那改善建议呢，按 SOP 该怎么做')
    const afterTurns = businessRequests().length
    check(
      afterTurns === afterMount,
      '三轮对话后对 CEP 的请求数仍为挂载期那一次',
      '挂载后 ' + String(afterMount) + ' 条，三轮后 ' + String(afterTurns) + ' 条'
    )
    check(third.includes('场景：timeliness-analysis'), '第三轮零命中仍判定为时效场景', '改造前这一句是 SCENE_UNRESOLVED')
    check(third.includes('"definition_version":"v2.3"'), '第三轮口径版本未丢失', '改造前第二轮就丢了 definition_version')
    say('第 3 轮注入文本（前 300 字）：')
    process.stdout.write(third.slice(0, 300) + '\n')

    // ---- 阶段 C：工具取数按 Profile 声明的通道接入 ----------------------
    say('')
    say('===== 阶段 C：工具取数（走 Profile 声明的通道，不是回源问上下文）=====')
    // 先读通道再取计数：读 Profile 本身也算一次业务请求，必须落在 beforeTool 之前，
    // 否则「mcp 通道零请求」这条断言会被自己这一读打脏。
    const toolChannel = await readToolChannel('query_metric')
    const beforeTool = businessRequests().length
    const toolResult = await warm.registrations.get('query_metric').execute({}, { agent })

    if (toolChannel === 'mcp' || toolChannel === 'cli') {
      // 直连 Provider：运行时在自己进程里拉起 MCP 服务端 / 执行 CLI，
      // 自己不向 CEP 要凭证、也不打 /v1/providers/{id}/read——这正是本轮
      // 「不再由 CEP 代取数据」的证据。
      //
      // 【注意不能笼统断言「零请求」】
      // Provider 自己的接入程序（本仓库的 mcp-server）内部可能仍然访问 CEP，
      // 那是 Provider 侧的实现选择，不是运行时代理。把它算进「运行时回源」
      // 会把两种完全不同的链混成一条，所以只数运行时自己能发的那两类端点。
      await new Promise((done) => setTimeout(done, 600))
      const toolRequests = businessRequests().slice(beforeTool)
      const runtimeMediated = toolRequests.filter(
        (item) => item.path === '/v1/capability-tokens' || item.path.startsWith('/v1/providers/')
      )
      check(
        runtimeMediated.length === 0,
        'channel=' + toolChannel + ' 时运行时不经 CEP 代取（无凭证签发、无 providers 直读）',
        runtimeMediated.map((item) => item.method + ' ' + item.path).join('、')
      )
      if (toolRequests.length > 0) {
        say(
          '说明：Provider 接入程序自身访问了 ' +
            toolRequests.map((item) => item.method + ' ' + item.path).join('、') +
            '——这是 Provider 侧实现，不是运行时代理；运行时的链路证据是 stderr 里的 spawn 与协议帧。'
        )
      }
      check(
        toolResult.text.includes('来源：'),
        '片段带来源',
        toolResult.text.split('\n')[1] === undefined ? '' : toolResult.text.split('\n')[1].slice(0, 80)
      )
      say('取数通道 ' + toolChannel + '：运行时按 Profile 下发的接入描述直连 Provider（见 stderr 的进程与帧日志）。')
    } else {
      await waitForLog((list) => list.length >= beforeTool + 2, 3000)
      const toolRequests = businessRequests().slice(beforeTool)
      check(
        toolRequests.length === 2 &&
          toolRequests[0].path === '/v1/capability-tokens' &&
          toolRequests[1].path === '/v1/providers/metric_platform/read',
        'channel=http 时取数只发两次请求：签发凭证 + Provider 直读',
        toolRequests.map((item) => item.method + ' ' + item.path).join(' 然后 ')
      )
      check(
        toolResult.text.includes('source_uri') || toolResult.text.includes('来源：'),
        '片段带来源',
        toolResult.text.split('\n')[1] === undefined ? '' : toolResult.text.split('\n')[1].slice(0, 80)
      )
    }

    // ---- 阶段 D：本地账本回传 -------------------------------------------
    say('')
    say('===== 阶段 D：本地账本（先落盘，再批量回传）=====')
    const beforeFlush = businessRequests().length
    for (const disposable of warm.effects) {
      // ctx.effect 的返回值就是 disposer，调用它等于插件被卸载（触发最后一次回传）。
      const result = await disposable()
      if (result !== undefined) await result
    }
    await waitForLog((list) => list.length >= beforeFlush + 1, 4000)
    const flushRequests = businessRequests().slice(beforeFlush)
    check(
      flushRequests.length === 1 && flushRequests[0].path === '/v1/manifests/batch',
      '退出时只有一次批量回传',
      flushRequests.map((item) => item.method + ' ' + item.path + ' -> ' + item.status).join('、')
    )
    check(existsSync(join(home, 'manifests')), '本地账本目录已生成', join(home, 'manifests'))

    // ---- 阶段 E：停掉 CEP，用缓存 Profile 启动 --------------------------
    say('')
    say('===== 阶段 E：停掉 CEP，再用同一份本地缓存启动 =====')
    await stopService()
    say('CEP 服务已停止（端口 ' + String(endpoint.port) + ' 不再监听）')

    const offline = createCtxStub()
    const warnings = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk, encoding, callback) => {
      warnings.push(String(chunk))
      return originalWrite(chunk, encoding, callback)
    }
    try {
      await mount(offline, home)
    } finally {
      process.stderr.write = originalWrite
    }

    const offlineSkillSections = offline.sections.filter((item) => String(item.name).startsWith('context:skill:'))
    check(
      offline.sections.length === 1 + offlineSkillSections.length,
      'CEP 停掉后仍注册了稳定段（含 skill 正文）',
      '段名 ' + offline.sections.map((s) => s.name).join(',')
    )
    check(offline.registrations.size === 3, 'CEP 停掉后仍注册了三个工具', [...offline.registrations.keys()].join(','))
    const joined = warnings.join('')
    check(joined.includes('CEP 不可达'), 'stderr 打出了明显的离线告警', '')
    check(joined.includes('本地缓存 Profile'), '告警说明了正在用缓存', '')
    for (const line of joined.split('\n')) {
      if (line.includes('CEP 不可达') || line.includes('使用了本地缓存')) say('  告警原文：' + line)
    }

    const offlineAgent = { session: { id: 'sess-offline' }, ctx: { tools: {} } }
    const offlineTurn = await runTurn(offline, offlineAgent, 1, '最近华南区域转运时效为什么下降？')
    check(offlineTurn.includes('场景：timeliness-analysis'), '离线时回合段照常注入', '')
    check(offlineTurn.includes('"definition_version":"v2.3"'), '离线时口径约束来自缓存 Profile', '')

    // 再起一次服务，避免演示结束后端口上留着空档影响下一个跑的人。
    await startService()
    say('CEP 服务已重新启动：' + endpoint.baseUrl)
  } finally {
    await stopService()
    rmSync(home, { recursive: true, force: true })
  }

  say('')
  if (failures.length === 0) {
    say('全部断言通过：挂载期 1 次回源、对话期 0 次回源、取数走 Provider 直连、离线可用缓存启动。')
    return
  }
  say('失败断言 ' + String(failures.length) + ' 条：' + failures.join('；'))
  process.exitCode = 1
}

await main()
