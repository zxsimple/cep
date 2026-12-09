#!/usr/bin/env node
/**
 * CEP MCP 服务端入口：JSON-RPC 2.0 over stdio。
 *
 * 【stdout 是协议流，不是日志流】
 * 本进程的 stdout 只允许出现协议帧，一行一个 JSON。所有诊断、就绪信息、异常
 * 都走 stderr。这条纪律不是洁癖：宿主按行读 stdout 并逐行 JSON.parse，混进一行
 * 日志就会产生一个「无法解析的帧」，轻则告警、重则判定服务端损坏并整条摘掉。
 *
 * 【CEP 不可达不退出】
 * 宿主把「子进程退出」理解为「这个 MCP 服务端坏了」，会连同已注册的工具一起
 * 摘掉；而 CEP 短暂重启是可以自愈的。因此连接失败只在 tools/call 的返回里体现
 * 为 isError，进程继续活着等下一次调用。
 *
 * 【路径从自身位置推导】
 * 整个 code/ 目录会被整体移动，因此本文件不写死任何绝对路径：模块用相对导入，
 * 其他一切（服务地址、身份）都来自环境变量。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。本文件不使用反引号
 * 与模板字符串。
 */

import process from 'node:process'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

import { createCepClient } from './cep-client.js'
import { createFrameWriter, createProtocol, parseFrame } from './mcp-protocol.js'
import { createToolRunner } from './tools.js'

/** 环境变量默认值：面向本机 demo 的 CEP 服务。 */
const DEFAULTS = Object.freeze({
  baseUrl: 'http://127.0.0.1:8010',
  principal: 'sub:u-mcp@sf',
  scopes: 'metric:read:sc,ontology:read:logistics,rag:read:kb'
})

/** 服务端身份，出现在 initialize 回帧的 serverInfo 里。 */
const SERVER_INFO = Object.freeze({
  name: 'cep-mcp-server',
  version: '0.1.0'
})

/**
 * 往 stderr 写一行诊断。
 *
 * 单独封一层是为了让「日志只能走 stderr」变成一处可审查的代码，而不是散落在
 * 各处的 process.stderr.write。写了 stderr 也不会因为管道断开而抛错：
 * 宿主先关 stderr 再关进程是常见时序，那种情况下继续跑就是对的。
 */
function log(line) {
  try {
    process.stderr.write('[cep-mcp-server] ' + line + '\n')
  } catch {
    // stderr 已关闭：静默继续，日志丢了不影响协议。
  }
}

/**
 * 从环境变量读配置。
 *
 * 参数:
 *   env: 环境变量对象，默认 process.env；测试可注入。
 * 返回:
 *   { baseUrl, principal, scopes }。空值一律回落到默认值：宿主给一个空串
 *   通常意味着「没配置」，而不是「要求空主体」。
 */
export function readConfig(env) {
  const source = env !== null && typeof env === 'object' ? env : {}

  const readText = (key, fallback) => {
    const raw = source[key]
    if (typeof raw !== 'string' || raw.trim() === '') {
      return fallback
    }
    return raw.trim()
  }

  const scopes = readText('CEP_SCOPES', DEFAULTS.scopes)
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '')

  return {
    baseUrl: readText('CEP_BASE_URL', DEFAULTS.baseUrl),
    principal: readText('CEP_PRINCIPAL', DEFAULTS.principal),
    scopes
  }
}

/**
 * 启动 stdio 服务端。
 *
 * 参数:
 *   options.stdin: 输入流，默认 process.stdin。
 *   options.stdout: 协议输出流，默认 process.stdout。
 *   options.env: 环境变量，默认 process.env。
 * 返回:
 *   { config, protocol, done }：done 是一个在输入结束且所有在途请求处理完后
 *   resolve 的 Promise，测试靠它等待优雅退出。
 */
export function startServer(options) {
  const settings = options && typeof options === 'object' ? options : {}
  const stdin = settings.stdin === undefined ? process.stdin : settings.stdin
  const stdout = settings.stdout === undefined ? process.stdout : settings.stdout
  const config = readConfig(settings.env === undefined ? process.env : settings.env)

  const client = createCepClient({
    baseUrl: config.baseUrl,
    principal: config.principal,
    scopes: config.scopes
  })

  const runner = createToolRunner({ client })
  const writer = createFrameWriter(stdout, (cause) => {
    log('写协议帧失败：' + (cause instanceof Error ? cause.message : String(cause)))
  })

  const protocol = createProtocol({
    serverInfo: SERVER_INFO,
    listTools: () => runner.list(),
    callTool: (name, args) => runner.call(name, args),
    onLog: log
  })

  // 在途请求计数：EOF 之后可能还有一次 tools/call 正在等 CEP 回包，必须等它
  // 写完帧再收尾，否则宿主会看到一个「请求发出去了、连接就断了」的假故障。
  let inFlight = 0
  let inputClosed = false
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })

  const settleIfDrained = () => {
    if (inputClosed && inFlight === 0) {
      resolveDone()
    }
  }

  const handleLine = async (line) => {
    const parsed = parseFrame(line)
    if (parsed === null) {
      return
    }
    if (parsed.errorFrame !== undefined) {
      writer.write(parsed.errorFrame)
      log('收到无法解析的帧，已回 parse error')
      return
    }

    inFlight += 1
    try {
      const response = await protocol.handle(parsed.message)
      if (response !== null && response !== undefined) {
        writer.write(response)
      }
    } catch (cause) {
      // 处理器自己已经兜过绝大多数异常；走到这里说明是最后一层，回一个协议
      // 错误帧并继续跑，绝不让一次畸形输入杀掉整个服务端。
      const message = cause instanceof Error ? cause.message : String(cause)
      log('处理帧时抛出异常：' + message)
      const id = parsed.message !== null && typeof parsed.message === 'object' ? parsed.message.id : null
      writer.write({
        jsonrpc: '2.0',
        id: id === undefined ? null : id,
        error: { code: -32603, message: '服务端内部错误：' + message }
      })
    } finally {
      inFlight -= 1
      settleIfDrained()
    }
  }

  const reader = createInterface({ input: stdin, crlfDelay: Infinity })

  // 串行化处理：MCP 本身允许并发，但按行顺序回帧能让「谁先问谁先答」可预期，
  // 而取数是毫秒级的只读调用，串行带来的延迟可以忽略。
  let queue = Promise.resolve()
  reader.on('line', (line) => {
    queue = queue.then(() => handleLine(line))
  })

  reader.on('close', () => {
    inputClosed = true
    log('stdin 已结束（EOF），等待在途请求收尾后退出')
    // 队列里可能还有未开始的行，等它跑完再判定是否排空。
    queue.then(() => {
      inputClosed = true
      settleIfDrained()
    })
    settleIfDrained()
  })

  return { config, protocol, done }
}

/** 判断当前模块是不是被直接执行（而不是被测试导入）。 */
function isMainModule() {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') {
    return false
  }
  // 用 file URL 比较而不是字符串比较：路径里的符号链接、相对写法都会被统一。
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

if (isMainModule()) {
  const { config, done } = startServer({})

  // 就绪信息写 stderr：宿主在 initialize 之前就会读它，而 stdout 此刻必须干净。
  log(
    '就绪 baseUrl=' +
      config.baseUrl +
      ' principal=' +
      config.principal +
      ' scopes=' +
      config.scopes.join(',') +
      ' 工具=query_metric, query_ontology, search_kb'
  )

  // 进程级兜底：未捕获异常不能让进程崩——宿主会以为服务端坏了。记一笔继续跑。
  process.on('uncaughtException', (cause) => {
    log('未捕获异常（已忽略并继续）：' + (cause instanceof Error ? cause.stack || cause.message : String(cause)))
  })
  process.on('unhandledRejection', (cause) => {
    log('未处理的 Promise 拒绝（已忽略并继续）：' + (cause instanceof Error ? cause.stack || cause.message : String(cause)))
  })

  done.then(() => {
    log('已排空，正常退出')
    process.exitCode = 0
  })
}
