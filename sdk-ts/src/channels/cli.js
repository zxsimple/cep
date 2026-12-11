/**
 * CLI 通道（channels/cli）：把 Provider 的访问能力当成一个外部命令来接。
 *
 * 【为什么 CLI 也算一种能力供给方式】
 * 不是每个 Provider 都愿意或能够提供 MCP 服务端。有的团队只给了一个只读命令行工具
 * （自己的取数脚本、某个平台的官方 CLI），那就是它提供访问能力的方式。强行要求所有
 * Provider 都包装成 MCP，等价于要求它们为 SDK 改造自己——这与「给接入方式」的方向相反。
 * 因此 Profile 可以下发 channel=cli 加 channel_config（command 与 args_template），
 * 由本执行器按占位符把工具参数拼进命令行、执行、再把 stdout 的 JSON 转成片段。
 *
 * 【安全边界】
 * 本通道只做「拼参数并执行一条声明过的命令」，绝不接受模型临时指定的命令：
 * command 与 args_template 都来自 Profile 编译产物，模型能影响的只有被替换进占位符的
 * 参数值。一个能执行任意命令的通道，等于把宿主主机的 shell 交给了模型。
 *
 * 【stdout 必须是 JSON】
 * 命令的 stdout 按 JSON 解析：Provider 的 CLI 只要能吐结构化结果，就不必为它写适配代码。
 * 解析失败时把原文放进错误信息，而不是假装成功返回空结果——「命令跑出非 JSON」几乎总是
 * 拼错了子命令或把诊断信息打到了 stdout，原文是唯一能让人当场定位的信息。
 *
 * 【DECISIONS D3】
 * env 只由 channel_config.env 的字符串值加 options.providerEnv 合并，不继承宿主
 * process.env。PATH 由适配器显式补，SDK 不替它猜。
 *
 * 【DECISIONS D4】
 * 参数模板一律不做路径拼接：它们是命令行开关，不是路径。命令本身只有「像路径的」
 * 相对命令才按 root_hint 锚定，裸命令名交还给 PATH。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { spawn } from 'node:child_process'

import {
  CliConfigError,
  CliExecutionError,
  CliOutputError,
  isPlainObject
} from '../errors.js'
import { anchorPath, isAbsoluteLike, looksLikePath } from '../paths.js'
import { mergeEnv, resolveRoot } from './mcp.js'

/** 默认执行上限：CLI 常带网络往返，比 MCP 的默认值给宽一点。 */
const DEFAULT_TIMEOUT_MS = 20000

/** 截断原文的长度上限：错误信息要能贴进日志，不能把整份输出都塞进去。 */
const RAW_LIMIT = 2000

/** 裸名 node 的候选写法。 */
const NODE_COMMAND_NAMES = Object.freeze(['node', 'nodejs'])

/** 占位符的合法形态。 */
const PLACEHOLDER_PATTERN = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/

/** 模板里所有花括号候选。 */
const PLACEHOLDER_CANDIDATE_PATTERN = /\{[^{}]*\}/g

/** 单个占位符的匹配。 */
const PLACEHOLDER_REPLACE_PATTERN = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** 判断一个值是不是「非空字符串」。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 把任意抛出物渲染成一句话。 */
function describeCause(cause) {
  if (cause instanceof Error) return cause.name + '：' + cause.message
  return String(cause)
}

/**
 * 截断长文本，保留尾部（尾部通常是真正的错误原因）。
 * @param {unknown} text 原文。
 * @param {number} limit 保留长度。
 * @returns {string} 截断结果。
 */
export function tail(text, limit) {
  const value = typeof text === 'string' ? text : String(text === undefined ? '' : text)
  if (value.length <= limit) return value
  return '…（前 ' + String(value.length - limit) + ' 字符已截断）' + value.slice(value.length - limit)
}

/**
 * 把占位符替换成工具参数。
 *
 * 占位符写法是 {参数名}。取值规则：字符串原样；数字与布尔转字符串；
 * 数组用英文逗号连接；对象 JSON 序列化；未声明则抛错，不替换成空串。
 *
 * 未知占位符必须抛错：替换成空串的后果是命令照样执行、只是少了那一条约束，
 * 于是拿到一份看起来正常但口径不对的结果——没有任何报错，结论却是错的。
 *
 * 非法占位符名（{max-results}、{}、{ 1abc }）同样抛错，且必须在替换之前扫：
 * 参数值本身可能是对象的 JSON 序列化（含花括号），替换之后再扫会把正常值误判成
 * 残留占位符。
 * @param {unknown} template 单个参数模板。
 * @param {unknown} values 可用取值。
 * @returns {string} 替换结果。
 */
export function expandTemplate(template, values) {
  const source = typeof template === 'string' ? template : String(template)
  const available = isPlainObject(values) ? values : {}

  for (const candidate of source.match(PLACEHOLDER_CANDIDATE_PATTERN) || []) {
    if (PLACEHOLDER_PATTERN.test(candidate)) continue
    throw new CliConfigError(
      'CLI 参数模板里有无法解析的占位符：' + candidate +
        '。占位符只允许字母或下划线开头、仅含字母数字下划线，例如 {measure}。' +
        '把非法名原样传给命令等于让命令少一条约束却照常执行。'
    )
  }

  return source.replace(PLACEHOLDER_REPLACE_PATTERN, (whole, name) => {
    if (Object.hasOwn(available, name) === false || available[name] === undefined || available[name] === null) {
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
}

/**
 * 把 args_template 展开成真正要执行的参数数组。
 *
 * 支持数组（每个元素一个参数）与字符串（按空白切分）两种写法。字符串先切分再替换，
 * 因此参数值本身带空格也不会被切碎——反过来先替换再切分就会把含空格的值拆成两个参数。
 * @param {unknown} argsTemplate Profile 声明的参数模板。
 * @param {unknown} values 占位符取值。
 * @returns {string[]} 展开后的参数。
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
 * 把命令 stdout 的 JSON 转成 SDK 的内部片段结构。
 *
 * 认得三种形态：对象里带 fragments 数组；顶层就是数组；其它对象或标量当成一条无来源片段。
 * @param {unknown} parsed 已解析的 JSON。
 * @param {number} latencyMs 实测耗时。
 * @returns {{fragments: object[], filteredOut: number, warnings: string[], latencyMs: number}} 内部结构。
 */
export function toInternalResult(parsed, latencyMs) {
  const measured = Number.isFinite(latencyMs) ? latencyMs : 0
  if (Array.isArray(parsed)) {
    return { fragments: parsed, filteredOut: 0, warnings: [], latencyMs: measured }
  }
  if (isPlainObject(parsed)) {
    const fragments = Array.isArray(parsed.fragments) ? parsed.fragments : null
    const filteredOut = typeof parsed.filteredOut === 'number'
      ? parsed.filteredOut
      : typeof parsed.filtered_out === 'number'
        ? parsed.filtered_out
        : 0
    const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map((item) => String(item)) : []
    if (fragments !== null) return { fragments, filteredOut, warnings, latencyMs: measured }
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
 * @param {object} options {server, channelConfig, pathRoots, rootOverride, defaultRoot,
 *   nodeExecutable, providerEnv, defaultArguments, timeoutMs, logger, cwd}。
 * @returns {object} {invoke, close, describe}。
 */
export function createCliChannel(options) {
  const settings = isPlainObject(options) ? options : {}
  const logger = settings.logger === undefined ? null : settings.logger
  const server = isPlainObject(settings.server) ? settings.server : null
  const config = server === null
    ? isPlainObject(settings.channelConfig) ? settings.channelConfig : {}
    : { command: server.command, args_template: server.argsTemplate, env: settings.channelConfig === undefined ? {} : settings.channelConfig.env }

  const commandText = typeof config.command === 'string' ? config.command.trim() : ''
  if (commandText === '') {
    throw new CliConfigError(
      'CLI 通道需要 channel_config.command（要执行的程序），当前为空。' +
        'CLI 通道只执行 Profile 声明过的命令，不接受模型临时指定的命令。'
    )
  }

  const root = server === null ? resolveRoot(config.root_hint, settings) : null
  const nodeExecutable = isNonEmptyString(settings.nodeExecutable) ? settings.nodeExecutable.trim() : ''

  let command = commandText
  if (NODE_COMMAND_NAMES.includes(commandText)) {
    if (nodeExecutable !== '') {
      command = nodeExecutable
    } else if (settings.useProcessExecPath !== false) {
      // 执行器允许这一处环境依赖：运行本代码的进程自身一定是一个 Node。
      command = process.execPath
    }
  } else if (root !== null && isAbsoluteLike(command) === false && looksLikePath(command)) {
    command = anchorPath(command, root)
  }

  const declaredCwd = isNonEmptyString(config.cwd) ? config.cwd.trim() : ''
  const cwd = declaredCwd !== ''
    ? anchorPath(declaredCwd, root)
    : isNonEmptyString(settings.cwd)
      ? settings.cwd.trim()
      : root

  const env = mergeEnv(config.env, settings.providerEnv)
  const timeoutMs = Number.isFinite(settings.timeoutMs)
    ? settings.timeoutMs
    : Number.isFinite(config.timeout_ms)
      ? config.timeout_ms
      : DEFAULT_TIMEOUT_MS
  const defaults = isPlainObject(settings.defaultArguments) ? settings.defaultArguments : {}
  const argsTemplate = config.args_template === undefined ? [] : config.args_template
  const diagnostics = { runs: [], command, cwd }

  const invoke = async (toolName, args) => {
    const values = {
      ...defaults,
      ...(isPlainObject(args) ? args : {}),
      tool: toolName === undefined ? '' : String(toolName)
    }
    const argv = expandArgsTemplate(argsTemplate, values)

    const startedAt = highResNow()
    const outcome = await runCommand({ command, args: argv, cwd, env, timeoutMs })
    const latencyMs = highResNow() - startedAt

    const record = {
      command,
      args: argv,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      stderrTail: tail(outcome.stderr, 500)
    }
    diagnostics.runs.push(record)
    if (isPlainObject(logger) && typeof logger.info === 'function') {
      logger.info('CLI 通道执行：' + command + ' ' + argv.join(' ') + '（退出码 ' + String(outcome.exitCode) + '）')
    }

    if (outcome.timedOut === true) {
      throw new CliExecutionError(
        'CLI 通道执行超时（' + String(timeoutMs) + ' ms），已终止进程：' + command + ' ' + argv.join(' ') +
          (outcome.stderr.trim() === '' ? '' : '。stderr 原文：' + tail(outcome.stderr, RAW_LIMIT)),
        record
      )
    }

    if (outcome.exitCode !== 0) {
      throw new CliExecutionError(
        'CLI 通道命令以非零退出码结束（' + String(outcome.exitCode) + '）：' + command + ' ' + argv.join(' ') +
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
          '。命令：' + command + ' ' + argv.join(' '),
        { ...record, raw: outcome.stdout }
      )
    }

    const internal = toInternalResult(parsed, latencyMs)
    return {
      ...internal,
      diagnostics: {
        command,
        args: argv,
        cwd: cwd === null ? null : cwd,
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
    describe: () => ({ command, cwd: cwd === null ? null : cwd, argsTemplate })
  }
}

/**
 * 执行一次外部命令并收集输出。
 *
 * 超时用 SIGKILL 而不是 SIGTERM：SIGTERM 可能被程序忽略，而超时这条路径存在的意义
 * 就是「无论它愿不愿意都必须结束」。
 * @param {object} spec command、args、cwd、env、timeoutMs。
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, signal: string|null, timedOut: boolean}>} 执行结果。
 */
export function runCommand(spec) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    let child
    try {
      const spawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], env: spec.env }
      if (isNonEmptyString(spec.cwd)) spawnOptions.cwd = spec.cwd
      child = spawn(spec.command, spec.args, spawnOptions)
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
