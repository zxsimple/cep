/**
 * CLI 通道（channels/cli）：把 Provider 的访问能力当成一个外部命令来接。
 *
 * 【为什么 CLI 也算一种能力供给方式】
 * 不是每个 Provider 都愿意或能够提供 MCP 服务端。有的团队只给了一个只读命令行
 * 工具（自己的取数脚本、某个平台的官方 CLI），那就是它提供访问能力的方式。
 * 强行要求所有 Provider 都包装成 MCP，等价于要求它们为 CEP 改造自己——这跟
 * 「给接入方式，不代取数据」的方向正好相反。
 * 因此 Profile 可以下发 channel=cli 加 channel_config（command 与 args_template），
 * 由运行时按占位符把工具参数拼进命令行、执行、再把 stdout 的 JSON 转成证据。
 *
 * 【安全边界】
 * 本通道只做「拼参数并执行一条声明过的命令」，绝不接受模型临时指定的命令：
 * command 与 args_template 都来自 Profile 编译产物，模型能影响的只有被替换进
 * 占位符的参数值。这件事必须守住——一个能执行任意命令的通道，等于把宿主主机
 * 的 shell 交给了模型。
 *
 * 【stdout 必须是 JSON】
 * 命令的 stdout 按 JSON 解析：Provider 的 CLI 只要能吐结构化结果，运行时就不必
 * 为它写适配代码。解析失败时把原文放进错误信息，而不是假装成功返回空结果——
 * 「命令跑出非 JSON」几乎总是拼错了子命令或把诊断信息打到了 stdout，原文是唯一
 * 能让人当场定位的信息。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录，用于推导仓库根（禁止写死绝对路径）。 */
const CHANNELS_DIR = dirname(fileURLToPath(import.meta.url))

/** root_hint 到目录的映射，与 mcp 通道同一套口径。 */
const ROOT_HINTS = Object.freeze({
  cep: join(CHANNELS_DIR, '..', '..', '..'),
  cep_code: join(CHANNELS_DIR, '..', '..', '..'),
  runtime: join(CHANNELS_DIR, '..', '..')
})

/** 默认执行上限：CLI 常带网络往返，比 MCP 的默认值给宽一点。 */
const DEFAULT_TIMEOUT_MS = 20000

/** 截断原文的长度上限：错误信息要能贴进日志，不能把整份输出都塞进去。 */
const RAW_LIMIT = 2000

/** CLI 通道错误基类。 */
export class CliChannelError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'CliChannelError'
    this.channel = 'cli'
    this.details = details === undefined ? {} : details
  }
}

/** 配置类失败：命令为空、占位符不认识、参数模板形态不对。 */
export class CliConfigError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliConfigError'
  }
}

/** 执行类失败：非零退出码、超时、启动失败。 */
export class CliExecutionError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliExecutionError'
  }
}

/** 输出类失败：stdout 不是 JSON。 */
export class CliOutputError extends CliChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'CliOutputError'
  }
}

/** 判断一个值是不是「非空字符串」。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 把任意抛出物渲染成一句话。 */
function describeCause(cause) {
  if (cause instanceof Error) return cause.name + '：' + cause.message
  return String(cause)
}

/** 截断长文本，保留尾部（尾部通常是真正的错误原因）。 */
function tail(text, limit) {
  const value = typeof text === 'string' ? text : String(text === undefined ? '' : text)
  if (value.length <= limit) return value
  return '…（前 ' + String(value.length - limit) + ' 字符已截断）' + value.slice(value.length - limit)
}

/**
 * 解析 root_hint 到绝对目录。
 * @param {string|null} hint Profile 声明的根提示。
 * @param {string|null} override 调用方显式指定的根。
 * @returns {string} 绝对目录。
 * @throws {CliConfigError} 提示不认识时抛出。
 */
export function resolveRoot(hint, override) {
  if (isNonEmptyString(override)) return override
  const key = typeof hint === 'string' ? hint.trim() : ''
  if (key === '') return ROOT_HINTS.cep
  if (Object.hasOwn(ROOT_HINTS, key)) return ROOT_HINTS[key]
  throw new CliConfigError(
    'CLI 通道不认识 root_hint ' + JSON.stringify(key) + '：' +
      '可用的取值是 ' + Object.keys(ROOT_HINTS).join('、') + '。'
  )
}

/**
 * 把占位符替换成工具参数。
 *
 * 占位符写法是 {参数名}。取值规则：
 *   字符串 → 原样；
 *   数字/布尔 → String；
 *   数组 → 用英文逗号连接（CLI 最常用的一类「多值参数」）；
 *   对象 → JSON 序列化（让复杂的口径约束也能传下去）；
 *   未声明 → 抛错，不替换成空串。
 *
 * 【为什么未知占位符必须抛错】
 * 替换成空串的后果是命令照样执行、只是少了那一条约束，于是拿到一份看起来正常
 * 但口径不对的结果。这是最难发现的一类故障：没有任何报错，结论却是错的。
 *
 * @param {string} template 单个参数模板。
 * @param {object} values 可用取值。
 * @returns {string} 替换结果。
 * @throws {CliConfigError} 占位符在取值里不存在时抛出。
 */
export function expandTemplate(template, values) {
  const source = typeof template === 'string' ? template : String(template)
  const available = values !== null && typeof values === 'object' ? values : {}
  // 先扫一遍模板，拦住「看起来像占位符但名字不合规」的写法（{max-results}、{}、{ 1abc }）。
  // 必须在替换之前扫，不能替换之后扫结果：参数值本身可能是对象的 JSON 序列化
  // （含花括号），替换之后扫会把正常值误判成残留占位符。
  // 模板里不该出现花括号字面量（含 JSON），因此这里把所有 {...} 都当占位符候选：
  // 宁可让写错的模板在配置期就报错，也不要让它带着一个没人替换的坑去执行。
  for (const candidate of source.match(/\{[^{}]*\}/g) || []) {
    if (/^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(candidate)) continue
    throw new CliConfigError(
      'CLI 参数模板里有无法解析的占位符：' + candidate +
        '。占位符只允许字母或下划线开头、仅含字母数字下划线，例如 {measure}。' +
        '把非法名原样传给命令等于让命令少一条约束却照常执行。'
    )
  }

  const expanded = source.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) => {
    if (!Object.hasOwn(available, name) || available[name] === undefined || available[name] === null) {
      const keys = Object.keys(available)
      throw new CliConfigError(
        'CLI 参数模板里的占位符 ' + whole + ' 没有对应的取值。' +
          '本次可用的取值是：' + (keys.length === 0 ? '（空）' : keys.join('、')) + '。' +
          '替换成空串会让命令少一条约束却照常执行，因此这里直接报错。'
      )
    }
    const value = available[name]
    if (Array.isArray(value)) return value.map((item) => String(item)).join(',')
    if (typeof value === 'object') return JSON.stringify(value)
    return String(value)
  })

  return expanded
}

/**
 * 把 args_template 展开成真正要执行的参数数组。
 *
 * 支持两种写法：数组（每个元素一个参数），或字符串（按空白切分）。
 * 字符串先切分再替换，因此参数值本身带空格也不会被切碎——这是一个有意选择的
 * 顺序，反过来先替换再切分就会把含空格的值拆成两个参数。
 *
 * @param {string[]|string} argsTemplate Profile 声明的参数模板。
 * @param {object} values 占位符取值。
 * @returns {string[]} 展开后的参数。
 * @throws {CliConfigError} 模板形态不合法时抛出。
 */
export function expandArgsTemplate(argsTemplate, values) {
  if (argsTemplate === undefined || argsTemplate === null) return []
  if (Array.isArray(argsTemplate)) {
    return argsTemplate
      .filter((item) => typeof item === 'string')
      .map((item) => expandTemplate(item, values))
  }
  if (typeof argsTemplate === 'string') {
    const parts = argsTemplate.trim() === '' ? [] : argsTemplate.trim().split(/\s+/)
    return parts.map((item) => expandTemplate(item, values))
  }
  throw new CliConfigError(
    'CLI 通道的 args_template 必须是字符串数组或字符串，收到 ' + JSON.stringify(typeof argsTemplate) + '。'
  )
}

/**
 * 把命令 stdout 的 JSON 转成运行时内部结构。
 *
 * 认得三种形态：
 *   1. 对象里带 fragments 数组（与 Provider HTTP 的返回一致）；
 *   2. 顶层就是数组（把整个数组当证据列表）；
 *   3. 其它对象或标量（当成一条没有来源的片段）。
 *
 * @param {unknown} parsed 已解析的 JSON。
 * @param {number} latencyMs 实测耗时。
 * @returns {{fragments: object[], filteredOut: number, warnings: string[], latencyMs: number}} 内部结构。
 */
export function toInternalResult(parsed, latencyMs) {
  const measured = Number.isFinite(latencyMs) ? latencyMs : 0

  if (Array.isArray(parsed)) {
    return { fragments: parsed, filteredOut: 0, warnings: [], latencyMs: measured }
  }

  if (parsed !== null && typeof parsed === 'object') {
    const fragments = Array.isArray(parsed.fragments) ? parsed.fragments : null
    const filteredOut = typeof parsed.filteredOut === 'number'
      ? parsed.filteredOut
      : typeof parsed.filtered_out === 'number'
        ? parsed.filtered_out
        : 0
    const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map((item) => String(item)) : []
    if (fragments !== null) {
      return { fragments, filteredOut, warnings, latencyMs: measured }
    }
    return {
      fragments: [{ content: JSON.stringify(parsed), source_uri: undefined }],
      filteredOut,
      warnings,
      latencyMs: measured
    }
  }

  return {
    fragments: [{ content: String(parsed), source_uri: undefined }],
    filteredOut: 0,
    warnings: [],
    latencyMs: measured
  }
}

/**
 * 创建 CLI 通道。
 *
 * 参数:
 *   options.channelConfig: Profile 下发的接入描述（必填，含 command 与 args_template）。
 *   options.logger: 日志门面。
 *   options.rootOverride: 显式指定 root_hint 解析结果（测试用）。
 *   options.env: 追加给子进程的环境变量。
 *   options.timeoutMs: 执行上限。
 *   options.defaultArguments: 占位符取值的补充来源。
 *
 * 返回:
 *   { invoke(toolName, args), close(), describe() }。
 *
 * invoke 返回 { fragments, filteredOut, warnings, latencyMs }，另附 command 与
 * diagnostics 两个诊断字段。
 */
export function create(options) {
  const settings = options === null || options === undefined ? {} : options
  const config = settings.channelConfig === null || settings.channelConfig === undefined
    ? {}
    : settings.channelConfig
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new CliConfigError('CLI 通道的 channel_config 必须是对象。')
  }

  const logger = settings.logger === undefined || settings.logger === null ? null : settings.logger
  const command = typeof config.command === 'string' ? config.command.trim() : ''
  if (command === '') {
    throw new CliConfigError(
      'CLI 通道需要 channel_config.command（要执行的程序），当前为空。' +
        'CLI 通道只执行 Profile 声明过的命令，不接受模型临时指定的命令。'
    )
  }

  const root = resolveRoot(config.root_hint, settings.rootOverride)
  const declaredCwd = typeof config.cwd === 'string' && config.cwd.trim() !== '' ? config.cwd.trim() : root
  const cwd = declaredCwd.startsWith('/') ? declaredCwd : join(root, declaredCwd)

  const extraEnv = config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env)
    ? config.env
    : {}
  const overrideEnv = settings.env !== null && typeof settings.env === 'object' ? settings.env : {}
  const env = { ...process.env, ...extraEnv, ...overrideEnv }

  const timeoutMs = Number.isFinite(settings.timeoutMs)
    ? settings.timeoutMs
    : Number.isFinite(config.timeout_ms)
      ? config.timeout_ms
      : DEFAULT_TIMEOUT_MS

  const defaults = settings.defaultArguments !== null && typeof settings.defaultArguments === 'object'
    ? settings.defaultArguments
    : {}
  const argsTemplate = config.args_template === undefined ? [] : config.args_template

  const diagnostics = { runs: [], command, cwd }

  // 命令解析的三条口径：
  //   1. node/nodejs 换成当前进程的可执行文件：运行本代码的进程自身一定是 node，
  //      而子进程的 PATH 里不一定有它；
  //   2. 带路径分隔符的相对命令按 root_hint 锚定到仓库根，不依赖调用方的 cwd；
  //   3. 裸命令名（如 cepctl）保持原样，交给 PATH 解析——它可能来自 Provider 的
  //      安装目录，运行时无从推断。
  // 参数模板一律不做路径拼接：它们是命令行开关，不是路径。
  const resolvedCommand =
    command === 'node' || command === 'nodejs'
      ? process.execPath
      : isAbsolute(command)
        ? command
        : command.includes('/')
          ? join(root, command)
          : command

  const invoke = async (toolName, args) => {
    const values = {
      ...defaults,
      ...(args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}),
      tool: toolName === undefined ? '' : String(toolName)
    }
    const argv = expandArgsTemplate(argsTemplate, values)

    const startedAt = highResNow()
    const outcome = await runCommand({
      command: resolvedCommand,
      args: argv,
      cwd,
      env,
      timeoutMs
    })
    const latencyMs = highResNow() - startedAt

    const record = {
      command: resolvedCommand,
      args: argv,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      stderrTail: tail(outcome.stderr, 500)
    }
    diagnostics.runs.push(record)
    if (logger !== null) {
      logger.info('CLI 通道执行：' + resolvedCommand + ' ' + argv.join(' ') + '（退出码 ' + String(outcome.exitCode) + '）')
    }

    if (outcome.timedOut === true) {
      throw new CliExecutionError(
        'CLI 通道执行超时（' + String(timeoutMs) + ' ms），已终止进程：' + resolvedCommand + ' ' + argv.join(' ') +
          (outcome.stderr.trim() === '' ? '' : '。stderr 原文：' + tail(outcome.stderr, RAW_LIMIT)),
        record
      )
    }

    if (outcome.exitCode !== 0) {
      throw new CliExecutionError(
        'CLI 通道命令以非零退出码结束（' + String(outcome.exitCode) + '）：' + resolvedCommand + ' ' + argv.join(' ') +
          '。stdout 原文：' + (outcome.stdout.trim() === '' ? '（空）' : tail(outcome.stdout, RAW_LIMIT)) +
          '。stderr 原文：' + (outcome.stderr.trim() === '' ? '（空）' : tail(outcome.stderr, RAW_LIMIT)),
        record
      )
    }

    let parsed
    try {
      parsed = JSON.parse(outcome.stdout)
    } catch (cause) {
      throw new CliOutputError(
        'CLI 通道的 stdout 不是合法 JSON：' + describeCause(cause) +
          '。stdout 原文：' + (outcome.stdout.trim() === '' ? '（空）' : tail(outcome.stdout, RAW_LIMIT)) +
          '。命令：' + resolvedCommand + ' ' + argv.join(' '),
        { ...record, raw: outcome.stdout }
      )
    }

    const internal = toInternalResult(parsed, latencyMs)
    return {
      ...internal,
      diagnostics: {
        command: resolvedCommand,
        args: argv,
        cwd,
        exitCode: outcome.exitCode,
        stderrTail: tail(outcome.stderr, 500)
      }
    }
  }

  return {
    invoke,
    async close() {
      // CLI 通道按次执行、不持有长连接，因此没有需要释放的资源。
      // 显式提供 close 是为了让上层对所有通道用同一种关停口径。
    },
    describe: () => ({ command, cwd, argsTemplate })
  }
}

/**
 * 执行一次外部命令并收集输出。
 *
 * 超时用 SIGKILL 而不是 SIGTERM：SIGTERM 可能被程序忽略，而超时这条路径存在的
 * 意义就是「无论它愿不愿意都必须结束」。
 *
 * @param {object} spec command、args、cwd、env、timeoutMs。
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, signal: string|null, timedOut: boolean}>} 执行结果。
 */
function runCommand(spec) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    let child
    try {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (cause) {
      resolve({ stdout: '', stderr: describeCause(cause), exitCode: -1, signal: null, timedOut: false })
      return
    }

    const finish = (result) => {
      if (settled === true) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已退出。
      }
    }, spec.timeoutMs)

    if (child.stdout !== null) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
    }
    if (child.stderr !== null) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
    }

    child.on('error', (cause) => {
      finish({ stdout, stderr: stderr + describeCause(cause), exitCode: -1, signal: null, timedOut })
    })

    child.on('close', (code, signal) => {
      finish({ stdout, stderr, exitCode: code === null ? -1 : code, signal, timedOut })
    })
  })
}

/** 高精度毫秒时钟。 */
function highResNow() {
  const hrtime = typeof process === 'undefined' ? undefined : process.hrtime
  if (hrtime !== undefined && hrtime !== null && typeof hrtime.bigint === 'function') {
    return Number(hrtime.bigint()) / 1e6
  }
  return Date.now()
}
