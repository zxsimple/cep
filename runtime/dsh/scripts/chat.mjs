#!/usr/bin/env node
/**
 * 交互式对话（chat）：把 DSH Runtime 当 JSON-RPC 服务拉起来，逐行收问题、逐轮发
 * session/prompt，并把 session.event 里的助手文本与工具调用打印出来。
 *
 * 【它和 smoke.mjs 的区别】
 * smoke 只做 initialize 握手与 shutdown，证明装配能起；本脚本在握手之后真的发
 * session/prompt，并订阅 session.event 事件流。每个用户的每一行输入都是同一会话里
 * 的一轮（同一个 sessionId），所以多轮对话在本宿主上是宿主原生的能力，不需要
 * 适配器额外接什么。
 *
 * 【为什么 stdout 是 JSON-RPC 而这里还要打印文字】
 * DSH CLI 的 stdout 专供协议帧，插件日志走 stderr。本脚本是客户端，协议帧被它消费，
 * 打印给终端的是它自己整理的助手文本与工具调用——不能把原始帧直接吐到屏幕上，
 * 那会把对话界面淹掉。
 *
 * 【退出码约定】
 *   0  正常退出（/exit、/quit 或输入结束）
 *   2  进程起来了，但没有任何一轮成功（通常是模型凭据缺失或无效）
 *   1  真错误：缺环境变量、profile 未安装、握手失败、进程异常退出
 *
 * 环境变量（缺 DSH_NODE_EXECUTABLE 或 DSH_INSTALL_DIR 直接报错，不猜路径）：
 *   DSH_HOME              隔离 home，缺省为本仓库的 .cep-runtime
 *   DSH_NODE_EXECUTABLE   DSH 的 Electron 可执行文件
 *   DSH_INSTALL_DIR       DSH 包根目录（需含 lib/bin.js）
 *   DSH_PROVIDER          握手 provider，缺省 deepseek-official
 *   DSH_MODEL             握手 model，缺省 deepseek-flash
 *   DSH_CWD               initialize 的 cwd，缺省为当前目录
 *   CEP_BASE_URL / CEP_SCENE_HINT / CEP_PRINCIPAL / CEP_SCOPES
 *                         透传给 cep-context 插件（缺省值在 cordis.patch.yml 里）
 *
 * 用法:
 *   make dsh-chat
 *   node scripts/chat.mjs
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const PROFILE = 'cep-runtime'
const PROVIDER = process.env.DSH_PROVIDER ?? 'deepseek-official'
const MODEL = process.env.DSH_MODEL ?? 'deepseek-flash'
const TIMEOUT_MS = 30000
const EXIT_GRACE_MS = 10000
const TERM_GRACE_MS = 3000
const STDERR_TAIL_CHARS = 4000
// cep-context 挂载结论的两种落点（与 smoke.mjs 同一份判据）。
const MOUNT_MARKERS = ['已按 Profile 挂载', '按 failOpen 降级继续']
const MARKER_TIMEOUT_MS = 10000

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_DSH_HOME = path.join(REPO_ROOT, '.cep-runtime')
const DSH_HOME = process.env.DSH_HOME ?? DEFAULT_DSH_HOME
const NODE_EXECUTABLE = process.env.DSH_NODE_EXECUTABLE
const INSTALL_DIR = process.env.DSH_INSTALL_DIR
const CWD = process.env.DSH_CWD ?? process.cwd()
const SCENE_HINT = process.env.CEP_SCENE_HINT ?? 'timeliness-analysis'
const CEP_BASE_URL = process.env.CEP_BASE_URL ?? 'http://127.0.0.1:8010'
const HOST_NAME = 'DSH Runtime'

// 子进程诊断全量攒起来：成功时不用，失败时只回尾部若干字符，避免刷屏。
const stderrChunks = []
function stderrText() {
  return stderrChunks.join('')
}
function stderrTail(limit) {
  const all = stderrText()
  return all.length <= limit ? all : all.slice(all.length - limit)
}

function requireEnv() {
  const missing = []
  if (!NODE_EXECUTABLE) missing.push('DSH_NODE_EXECUTABLE')
  if (!INSTALL_DIR) missing.push('DSH_INSTALL_DIR')
  if (missing.length === 0) return null
  return (
    '错误：缺少必需环境变量 ' + missing.join('、') + '。\n' +
    '请先导出（路径按本机实际安装位置调整）：\n' +
    '  export DSH_NODE_EXECUTABLE=/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek\\ Harness\n' +
    '  export DSH_INSTALL_DIR=/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh\n' +
    '或用 make dsh-chat（Make 目标会自动填这两个变量）。'
  )
}

function isInsideAsar(target) {
  return target.split(path.sep).includes('app.asar')
}

const pending = new Map()
const turnWaiters = new Map()
let child = null
let childExit = null
let nextId = 1
let childPid = null

function settlePending(error) {
  for (const entry of pending.values()) entry.reject(error)
  pending.clear()
}

function failTurnWaiters(error) {
  for (const waiters of turnWaiters.values()) {
    for (const waiter of waiters) waiter.reject(error)
  }
  turnWaiters.clear()
}

function waitForResponse(id) {
  return new Promise((resolve, reject) => {
    if (childExit !== null) {
      reject(new Error('子进程已退出 code=' + childExit.code + ' signal=' + childExit.signal))
      return
    }
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('等待 id=' + id + ' 的响应超时（' + TIMEOUT_MS + ' 毫秒）'))
    }, TIMEOUT_MS)
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        pending.delete(id)
        reject(error)
      }
    })
  })
}

function writeFrame(frame) {
  if (!child || !child.stdin.writable) {
    throw new Error('stdin 不可写，子进程可能已退出')
  }
  if (childExit !== null) {
    throw new Error('子进程已退出 code=' + childExit.code + ' signal=' + childExit.signal)
  }
  child.stdin.write(JSON.stringify(frame) + '\n')
}

function request(method, params) {
  const id = nextId
  nextId += 1
  const answer = waitForResponse(id)
  writeFrame({ jsonrpc: '2.0', id, method, params })
  return answer
}

function notify(method, params) {
  writeFrame({ jsonrpc: '2.0', method, params })
}

/** 从 assistant/message 事件里取文本与工具调用。 */
function renderAssistantEvent(event) {
  const data = event.data === undefined || event.data === null ? {} : event.data
  const message = data.message === undefined || data.message === null ? {} : data.message
  const content = Array.isArray(message.content) ? message.content : []
  const texts = []
  const toolCalls = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      texts.push(block.text.trim())
    } else if (block.type === 'tool-call') {
      toolCalls.push({ name: String(block.name), arguments: String(block.arguments) })
    }
  }
  return { texts, toolCalls }
}

/** 解析 turn/end 的 reason 成一句人话。 */
function describeTurnEnd(reason) {
  if (reason === null || reason === undefined || typeof reason !== 'object') return '已完成'
  if (reason.kind === 'completed') return '已完成'
  if (reason.kind === 'max-tokens') return '达到输出上限'
  if (reason.kind === 'aborted') return '已取消'
  if (reason.kind === 'blocked') return '被拦截'
  if (reason.kind === 'error') {
    const error = reason.error === null || reason.error === undefined ? {} : reason.error
    return '出错：' + String(error.message === undefined ? error.code === undefined ? '未知错误' : error.code : error.message)
  }
  return String(reason.kind)
}

function waitForTurnEnd(sessionId) {
  return new Promise((resolve, reject) => {
    const list = turnWaiters.get(sessionId) ?? []
    list.push({ resolve, reject })
    turnWaiters.set(sessionId, list)
  })
}

function resolveTurnEnd(sessionId, reason) {
  const list = turnWaiters.get(sessionId)
  if (list === undefined) return
  turnWaiters.delete(sessionId)
  for (const waiter of list) waiter.resolve(reason)
}

function handleNotification(frame) {
  if (frame.method === 'session.event') {
    const params = frame.params === null || frame.params === undefined ? {} : frame.params
    const sessionId = String(params.sessionId ?? '')
    const event = params.event === null || params.event === undefined ? {} : params.event
    if (event.type === 'assistant/message') {
      const rendered = renderAssistantEvent(event)
      for (const text of rendered.texts) {
        process.stdout.write('助手> ' + text + '\n')
      }
      for (const call of rendered.toolCalls) {
        process.stdout.write('  · 调用工具 ' + call.name + '\n')
      }
    } else if (event.type === 'tool/result') {
      const data = event.data === null || event.data === undefined ? {} : event.data
      const message = data.message === null || data.message === undefined ? {} : data.message
      if (message.isError === true) {
        process.stdout.write('  · 工具调用失败（' + String(data.error === undefined ? '未给出原因' : (data.error.reason ?? data.error.code)) + '）\n')
      }
    } else if (event.type === 'turn/end') {
      const data = event.data === null || event.data === undefined ? {} : event.data
      resolveTurnEnd(sessionId, data.reason)
    }
    return
  }
  if (frame.method === 'session.status') return
  if (frame.method === 'session.query.completed') return
  if (frame.method === 'subagent.started') return
  if (frame.method === 'subagent.finished') return
  if (frame.method === 'user-question.cancelled') return
}

function handleLine(line) {
  const text = line.trim()
  if (text.length === 0) return
  let frame
  try {
    frame = JSON.parse(text)
  } catch {
    return
  }
  if (frame === null || typeof frame !== 'object') return
  const hasId = frame.id !== undefined && frame.id !== null
  const hasMethod = typeof frame.method === 'string'
  // 服务端发起的请求（例如 approval/request）：本客户端不声明这些能力，收到就明确拒绝，
  // 不静默丢弃——静默丢弃会让服务端一直等到超时，错误现场离真正原因很远。
  if (hasId && hasMethod) {
    writeFrame({
      jsonrpc: '2.0',
      id: frame.id,
      error: { code: -32601, message: 'CEP chat 客户端不支持服务端发起的 ' + frame.method }
    })
    return
  }
  if (!hasId) {
    if (hasMethod) handleNotification(frame)
    return
  }
  if (hasMethod) return
  const entry = pending.get(frame.id)
  if (!entry) return
  if (frame.error !== undefined && frame.error !== null) {
    const code = frame.error.code === undefined ? '未给出' : String(frame.error.code)
    const message = frame.error.message === undefined ? '未给出' : String(frame.error.message)
    entry.reject(new Error('内核返回 JSON-RPC 错误 code=' + code + ' message=' + message))
    return
  }
  entry.resolve(frame.result)
}

function spawnProfile() {
  const binPath = path.join(INSTALL_DIR, 'lib', 'bin.js')
  if (!isInsideAsar(binPath) && !existsSync(binPath)) {
    throw new Error('未找到 DSH 入口文件 ' + binPath + '，请检查 DSH_INSTALL_DIR 是否指向含 lib/bin.js 的包根目录')
  }
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE)
  if (!existsSync(path.join(profileDir, 'package.json'))) {
    throw new Error(
      '隔离 home 里没有安装 cep-runtime profile：' + profileDir + '。\n' +
      '先运行 make runtime-install（会在 ' + DSH_HOME + ' 下生成 profile 与 run.sh）。'
    )
  }
  child = spawn(NODE_EXECUTABLE, [binPath, '--profile', PROFILE], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk)
  })
  child.stdin.on('error', () => {
    // 进程已退出时写入 stdin 会带 EPIPE，由退出路径统一报错。
  })
  child.on('error', (error) => {
    childExit = { code: null, signal: null, error: error.message }
    settlePending(new Error('子进程启动失败：' + error.message))
    failTurnWaiters(new Error('子进程启动失败：' + error.message))
  })
  child.on('exit', (code, signal) => {
    childExit = { code, signal }
    settlePending(new Error('子进程提前退出 code=' + code + ' signal=' + signal))
    failTurnWaiters(new Error('子进程提前退出 code=' + code + ' signal=' + signal))
  })
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', handleLine)
  if (child.pid === undefined) throw new Error('子进程未拿到 pid，spawn 失败')
  childPid = child.pid
  return child.pid
}

async function waitForMountMarker() {
  const deadline = Date.now() + MARKER_TIMEOUT_MS
  for (;;) {
    const text = stderrText()
    for (const marker of MOUNT_MARKERS) {
      if (text.includes(marker)) return marker
    }
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function stopChild() {
  if (!child || childExit !== null) return childExit
  const waitExit = (ms) => new Promise((resolve) => {
    if (childExit !== null) {
      resolve(childExit)
      return
    }
    const timer = setTimeout(() => resolve(null), ms)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
  let result = await waitExit(EXIT_GRACE_MS)
  if (result === null) {
    child.kill('SIGTERM')
    result = await waitExit(TERM_GRACE_MS)
  }
  if (result === null) {
    child.kill('SIGKILL')
    result = await waitExit(TERM_GRACE_MS)
  }
  return result
}

async function shutdown() {
  try {
    if (child !== null && childExit === null) {
      await request('shutdown')
    }
  } catch {
    // 关闭失败不阻止退出：stopChild 还会做信号降级。
  }
  return stopChild()
}

function printHelp() {
  console.log('可用命令：')
  console.log('  /help     显示本帮助')
  console.log('  /new      下一轮开新会话（不续上一轮历史）')
  console.log('  /session  显示当前会话')
  console.log('  /exit     退出（/quit 亦可）')
  console.log('其余任何输入都作为本轮问题发给模型。')
}

function newSessionId() {
  return 'sess-' + String(Date.now()) + '-' + String(Math.floor(Math.random() * 1e6))
}

async function main() {
  const envError = requireEnv()
  if (envError !== null) {
    process.stderr.write(envError + '\n')
    return 1
  }

  // readline 必须在等待挂载/握手之前创建：stdin 是管道时内容可能很快就结束，
  // 等挂载完成再调 rl.question 会拿到 undefined（实测），用早建的 async iterator
  // 才能把已经到达的行先缓冲下来。终端交互下这不会改变任何行为。
  const terminal = process.stdout.isTTY === true
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal })
  const lineIterator = rl[Symbol.asyncIterator]()

  console.log('CEP Runtime · 交互模式')
  console.log('宿主=' + HOST_NAME + '，场景=' + SCENE_HINT + '，CEP=' + CEP_BASE_URL)
  console.log('正在挂载 Profile ...')

  let pid
  try {
    pid = spawnProfile()
  } catch (error) {
    process.stderr.write('启动失败：' + String(error.message) + '\n')
    rl.close()
    return 1
  }

  try {
    const result = await request('initialize', {
      cwd: CWD,
      provider: PROVIDER,
      model: MODEL,
      approvalRequests: false
    })
    if (result === null || typeof result !== 'object' || !result.serverInfo) {
      throw new Error('initialize 的 result 缺少 serverInfo 字段')
    }
    // 握手结果只用于断言，不打印：三个宿主的对话头部保持一致。
  } catch (error) {
    process.stderr.write('握手失败：' + String(error.message) + '\n')
    process.stderr.write('服务端诊断（stderr 尾部 ' + STDERR_TAIL_CHARS + ' 字符）：\n' + stderrTail(STDERR_TAIL_CHARS) + '\n')
    rl.close()
    await stopChild()
    return 1
  }

  const marker = await waitForMountMarker()
  if (marker === null) {
    process.stderr.write('cep-context 未完成挂载：' + String(MARKER_TIMEOUT_MS) + ' 毫秒内 stderr 里没有出现挂载标记。\n')
    process.stderr.write('服务端诊断（stderr 尾部 ' + STDERR_TAIL_CHARS + ' 字符）：\n' + stderrTail(STDERR_TAIL_CHARS) + '\n')
    rl.close()
    await stopChild()
    return 1
  }
  // 从 cep-context 的挂载日志里取场景与工具数，让三个宿主的挂载行格式一致。
  const mountMatch = /已按 Profile 挂载：场景=([^，]+)，[\s\S]*?工具=(\d+)/.exec(stderrText())
  const mountedScene = mountMatch === null ? SCENE_HINT : mountMatch[1]
  const mountedTools = mountMatch === null ? '?' : mountMatch[2]
  console.log('已挂载：profile=' + mountedScene + '，工具=' + mountedTools + ' 个')
  console.log('输入问题开始对话；/help 看命令，/exit 退出。')

  let sessionId = newSessionId()
  let turns = 0
  let succeeded = 0

  try {
    while (true) {
      if (terminal) process.stdout.write('你> ')
      const next = await lineIterator.next()
      if (next.done === true) break
      const prompt = String(next.value === undefined ? '' : next.value).trim()
      if (prompt === '') continue
      if (prompt === '/exit' || prompt === '/quit') break
      if (prompt === '/help') {
        printHelp()
        continue
      }
      if (prompt === '/new') {
        sessionId = newSessionId()
        console.log('下一轮将开新会话。')
        continue
      }
      if (prompt === '/session') {
        console.log('当前会话=' + sessionId)
        continue
      }

      turns += 1
      const startedAt = Date.now()
      const ended = waitForTurnEnd(sessionId)
      try {
        const receipt = await request('session/prompt', {
          sessionId,
          contentBlocks: [{ type: 'text', text: prompt }]
        })
        const reason = await ended
        const description = describeTurnEnd(reason)
        if (reason !== null && reason !== undefined && typeof reason === 'object' && reason.kind === 'error') {
          console.log('本轮失败：' + description)
        } else {
          succeeded += 1
        }
        console.log('（第 ' + String(turns) + ' 轮 · 用时 ' + String(Date.now() - startedAt) + 'ms）')
      } catch (error) {
        if (turnWaiters.has(sessionId)) turnWaiters.delete(sessionId)
        console.log('本轮失败：' + String(error === null || error === undefined ? '未知错误' : error.message))
      }
    }
  } finally {
    rl.close()
    await shutdown()
  }

  if (succeeded > 0 || turns === 0) {
    console.log('再见。')
    return 0
  }
  console.log('没有任何一轮成功：属于环境不足（例如模型凭据缺失或无效），补全后重试。')
  return 2
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write('失败：' + String(error === null || error === undefined ? '' : error.message) + '\n')
    // 兜底收尾：主流程若在 try/finally 之外抛错，子进程不能成为孤儿。
    stopChild().finally(() => {
      process.exitCode = 1
    })
  })
