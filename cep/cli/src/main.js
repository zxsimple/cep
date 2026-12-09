#!/usr/bin/env node
/**
 * cepctl：CEP 平台的命令行通道（cli/src/main.js）。
 *
 * 08-CEP平台完整流程案例说明.md 讲的是三个能力通道——Skill、MCP、CLI。本文件交付
 * 其中的 CLI 通道：让工程师与运维在没有 Agent、没有图形界面的情况下，用一条条
 * 可脚本化的命令走完同一条链路（解析场景、鉴权、路由、能力供给、组装、留痕、
 * 按需取数），并且看到的每一个数字都来自服务端返回，不由本地编造。
 *
 * 设计取舍（写在这里，因为它们是后续修改最容易破坏的约束）：
 *
 *   1. 零依赖、纯手写解析。不引入 commander 之类的框架：CLI 要被拷进没有网络、
 *      没有 npm 的运维机器上跑，依赖树是一笔长期负债；参数语法本身很小，手写
 *      解析反而能把「未知参数」这类错误说得更清楚。
 *   2. 退出码是脚本接口，不是装饰。0 成功、2 用法错误、3 CEP 业务错误、
 *      4 CEP 不可达。shell 里据退出码就能分流「改参数」「改配置」「去看服务」。
 *   3. 文本输出给人看，--json 给机器看。--json 一律输出服务端的契约键名
 *      （snake_case），可被 jq 直接按 openapi.json 取值。
 *   4. 缺失就是缺失，不拿 0 冒充。最典型的是 manifest 的 runtime_usage：为 null
 *      时打印「用量尚未由 Runtime 或模型网关回写」，绝不打印 0——0 会被读成
 *      「本次用了零个 token」，而事实是没有人回写过。
 *   5. 报警要显式。turn 段出现业务知识、片段 taint 为真，都必须打出醒目的中文
 *      警告，不能混在正常输出里被扫过去。
 *
 * 约定：注释与面向使用者的文本使用中文（全角标点），标识符使用英文。本文件不使用
 * 反引号与模板字符串，避免在 JSON、YAML、shell 里嵌入时产生转义歧义。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CepApiError, CepUnavailableError, createCepClient } from './cep-client.js'

// -- 常量 ---------------------------------------------------------------

/** 默认服务地址：与 Makefile 的 api 目标、08 案例的本地演示端口一致。 */
const DEFAULT_BASE_URL = 'http://127.0.0.1:8010'

/** 默认主体：CLI 的专用主体，与案例里的人名主体区分开，便于按主体查账本。 */
const DEFAULT_PRINCIPAL = 'sub:u-cli@sf'

/**
 * 默认能力域 scope：恰好是 timeliness-analysis 场景三个来源对应的三项。
 *
 * 为什么不把四个都塞进去：CLI 的默认值应当体现「最小可用」而不是「尽量宽松」。
 * 少一个关键 scope 时服务端会 Fail Closed 并给出可读错误，比默默多授权更容易
 * 发现权限配错。
 */
const DEFAULT_SCOPES = ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb']

/** 退出码。与文件头声明的四条一一对应，改这里要同步改 --help 里的说明。 */
const EXIT_OK = 0
const EXIT_USAGE = 2
const EXIT_CEP_ERROR = 3
const EXIT_UNREACHABLE = 4

/** 任务原文缺省值：/v1/tools/invoke 要求 task 非空，缺省时给一句可识别的占位说明。 */
const DEFAULT_TASK = '通用上下文取数（cepctl 未提供任务原文）'

/** 用例里出现的示例任务，帮助文本与 demo 共用，避免两处写法不一致。 */
const DEMO_TASK = '分析华南区域转运时效下降'

/**
 * purpose 到工具名的映射，取自 08 文档 §阶段 4 与 config/tools/catalog.yaml。
 *
 * 为什么 CLI 要自带这张表：服务端下发的是工具名与约束，不下发 purpose（ToolSpec
 * 里有意的裁剪——Agent 只需要知道「有什么工具、带什么约束」）。而人读输出时
 * 「这个工具是干什么的」恰恰最需要 purpose。因此这里补一层只读映射，并在输出里
 * 明确标注它是本地推导、不是服务端下发，避免把 CLI 的猜测当成契约字段。
 *
 * 表里没有的工具一律显示「未下发」，不做猜测。
 */
const PURPOSE_BY_TOOL = Object.freeze({
  query_metric: 'metric_definitions',
  query_ontology: 'business_semantics',
  search_kb: 'historical_cases_and_sop'
})

/** turn 段唯一允许的段名。业务知识一旦出现在这里，就是能力供给模式被绕过。 */
const TURN_ALLOWED_SECTION = 'task_context'

/** 业务知识出处的 URI 前缀：出现在 turn 段里即为预载业务知识。 */
const BUSINESS_URI_PREFIXES = ['metric://', 'onto://', 'kb://', 'memory://', 'sop://']

/** resolved_by 三个层级的中文说明。写在这里而不是散落在各处，便于对照优先级链。 */
const RESOLVED_BY_TEXT = Object.freeze({
  user_explicit: {
    label: '用户显式指定场景',
    why: '命令行给了 --scene，按优先级链第 1 级直接采用，不做任何推断。'
  },
  agent_default: {
    label: 'Agent 默认场景',
    why: '按 Agent 创建时配置的 default_profile 查表命中，属于优先级链第 2 级。'
  },
  intent_rules: {
    label: '意图规则分类',
    why:
      '按关键词与实体的确定性命中得出，属于优先级链第 3 级；' +
      '这不是向量语义匹配，命中的关键词、实体与得分都可复现。'
  }
})

/** 账本里单条记录的详情读取上限：超过这个条数就不再逐条补耗时，避免打出上百个请求。 */
const MANIFEST_DETAIL_LIMIT = 50

// -- 文本工具 -----------------------------------------------------------

/** 判断一个码位是否需要按双宽显示（CJK、全角标点、谚文等）。 */
function isWideCodePoint(code) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  )
}

/** 终端显示宽度：全角字符按 2 计。表格对齐必须按显示宽度算，否则中文场景名会错位。 */
function displayWidth(text) {
  let width = 0
  for (const char of String(text)) {
    width += isWideCodePoint(char.codePointAt(0)) ? 2 : 1
  }
  return width
}

/** 按显示宽度右侧补空格。 */
function padEndWidth(text, width) {
  const current = displayWidth(text)
  return current >= width ? String(text) : String(text) + ' '.repeat(width - current)
}

/** 单行化：把换行与连续空白压成一个空格，供摘要与表格使用。 */
function oneLine(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
}

/** 按字符数截断（不按字节），超出时补省略号。 */
function clampText(text, max) {
  const chars = Array.from(String(text === null || text === undefined ? '' : text))
  if (chars.length <= max) {
    return chars.join('')
  }
  return chars.slice(0, max).join('') + '…'
}

/** 渲染等宽表格：按显示宽度对齐，列之间两空格。 */
function renderTable(headers, rows) {
  const widths = headers.map((header, index) => {
    let width = displayWidth(header)
    for (const row of rows) {
      width = Math.max(width, displayWidth(row[index]))
    }
    return width
  })

  const lines = []
  lines.push(
    headers
      .map((header, index) =>
        index === headers.length - 1 ? String(header) : padEndWidth(header, widths[index])
      )
      .join('  ')
  )
  lines.push(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of rows) {
    // 最后一列不补齐：行尾空格会让复制出来的标识多带一串空白。
    lines.push(
      row
        .map((cell, index) =>
          index === row.length - 1 ? String(cell) : padEndWidth(cell, widths[index])
        )
        .join('  ')
    )
  }
  return lines
}

/** 一条分隔线加标题，用来切分人的阅读节奏。 */
function sectionRule(title, width) {
  const total = Number.isFinite(width) ? width : 72
  const plain = '── ' + title + ' '
  const fill = Math.max(4, total - displayWidth(plain))
  return plain + '─'.repeat(fill)
}

/** 醒目的横向告警带，用于「不可信证据」这种必须被看见的信息。 */
function banner(text) {
  const line = '!' + '='.repeat(Math.max(8, displayWidth(text) + 4)) + '!'
  return [line, '  ' + text, line]
}

/** 把键值对渲染成一行一行的缩进列表；值缺失时写「—」而不是留空。 */
function formatValue(value) {
  if (value === null || value === undefined) {
    return '—'
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (typeof value === 'object') {
    return JSON.stringify(value)
  }
  const text = String(value)
  return text === '' ? '—' : text
}

/** 把 constraints 之类的扁平字典渲染成 k=v 串，键按字典序，便于比对。 */
function formatFlatMap(map) {
  if (map === null || typeof map !== 'object' || Array.isArray(map)) {
    return '—'
  }
  const keys = Object.keys(map).sort()
  if (keys.length === 0) {
    return '（无）'
  }
  return keys.map((key) => key + '=' + formatValue(map[key])).join('  ')
}

// -- 参数解析 -----------------------------------------------------------

/**
 * 需要取值（而非开关）的选项集合。
 *
 * 单独列出来而不是靠「下一个字符是否以短横线开头」猜：--task --json 这种写法里
 * 任务原文恰好以短横线开头时，猜法会把选项当成值吞掉，报错信息会指向错误的位置。
 */
const VALUE_OPTIONS = new Set([
  '--base-url',
  '--principal',
  '--scopes',
  '--task',
  '--scene',
  '--default-profile',
  '--session',
  '--agent',
  '--purpose',
  '--constraint',
  '--on-date',
  '--limit',
  '--profile',
  '--outcome'
])

/** 开关型选项。 */
const FLAG_OPTIONS = new Set(['--json', '--help', '-h'])

/** 允许重复出现的选项：只有口径约束，写成 --constraint k=v 多次。 */
const REPEATABLE_OPTIONS = new Set(['--constraint'])

/** 用法错误：由解析或校验抛出，统一映射为退出码 2。 */
class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

/**
 * 解析命令行。
 *
 * 返回:
 *   { command, positionals, options, constraints, json, help }
 *
 * 规则:
 *   - 第一个非选项参数是子命令，其后的非选项参数进 positionals；
 *   - --key=value 与 --key value 两种写法都支持；
 *   - 未知选项直接抛 UsageError，而不是静默忽略：静默忽略会让 --task 拼错时
 *     命令带着缺省任务跑出「看起来成功」的结果。
 */
function parseArgv(argv) {
  const options = {}
  const constraints = []
  const positionals = []
  let command = null

  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index])

    if (!token.startsWith('-')) {
      if (command === null) {
        command = token
      } else {
        positionals.push(token)
      }
      continue
    }

    let name = token
    let inlineValue = null
    const eq = token.indexOf('=')
    if (token.startsWith('--') && eq > 2) {
      name = token.slice(0, eq)
      inlineValue = token.slice(eq + 1)
    }

    if (FLAG_OPTIONS.has(name)) {
      if (inlineValue !== null) {
        throw new UsageError('选项 ' + name + ' 是开关，不接受取值：' + token)
      }
      if (name === '--json') {
        options.json = true
      } else {
        options.help = true
      }
      continue
    }

    if (!VALUE_OPTIONS.has(name)) {
      throw new UsageError(
        '未知选项：' + token + '。用 cepctl --help 查看支持的选项，' +
          '或 cepctl <子命令> --help 查看该子命令的参数'
      )
    }

    let value = inlineValue
    if (value === null) {
      if (index + 1 >= argv.length) {
        throw new UsageError('选项 ' + name + ' 缺少取值，例如 ' + name + ' <值>')
      }
      value = String(argv[index + 1])
      index += 1
    }

    if (REPEATABLE_OPTIONS.has(name)) {
      constraints.push(value)
      continue
    }
    options[name] = value
  }

  return {
    command,
    positionals,
    options,
    constraints,
    json: options.json === true,
    help: options.help === true
  }
}

/** 读取选项值：命令行优先，其次环境变量，最后内置缺省。 */
function pickOption(options, name, envName, fallback, env) {
  // 先看命令行是否出现过这个参数，而不是看它的值是否非空。
  // 区别在于 --scopes "" 的语义：用户显式给空串，通常就是想表达「一个能力域都没有」，
  // 用来验证零权限时的 Fail Closed 行为。若按「值非空」判断，它会静默回落到默认三项，
  // 于是「零权限」永远测不出来——这属于静默失效，比报错更难发现。
  const providedOnCli = Object.prototype.hasOwnProperty.call(options, name)
  if (providedOnCli) {
    const raw = options[name]
    if (typeof raw !== 'string') {
      throw new UsageError('参数 ' + name + ' 需要一个值')
    }
    return raw.trim()
  }

  const fromEnv = envName ? env[envName] : undefined
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.trim()
  }
  return fallback
}

/** 逗号分隔的 scope 串转数组：去空、去重、保序。 */
function parseScopes(raw) {
  const parts = String(raw)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  return Array.from(new Set(parts))
}

/**
 * 把 --constraint k=v 解析成扁平字典。
 *
 * 值做最小类型推断：true、false 转布尔，纯数字串转数字，其余保持字符串。这样
 * --constraint max_results=5 下发的就是数字 5，而不是字符串「5」。
 */
function parseConstraints(pairs) {
  const result = {}
  for (const pair of pairs) {
    const text = String(pair)
    const eq = text.indexOf('=')
    if (eq <= 0) {
      throw new UsageError(
        '口径约束必须写成 k=v：' + text + '。例如 --constraint measure=转运时效'
      )
    }
    const key = text.slice(0, eq).trim()
    const rawValue = text.slice(eq + 1).trim()
    if (key === '') {
      throw new UsageError('口径约束的键不能为空：' + text)
    }
    if (rawValue === 'true') {
      result[key] = true
    } else if (rawValue === 'false') {
      result[key] = false
    } else if (/^-?\d+(\.\d+)?$/.test(rawValue)) {
      result[key] = Number(rawValue)
    } else {
      result[key] = rawValue
    }
  }
  return result
}

// -- 帮助文本 -----------------------------------------------------------

const GLOBAL_HELP = [
  'cepctl —— CEP 平台的命令行通道',
  '',
  '用法：',
  '  cepctl <子命令> [参数] [全局选项]',
  '',
  '子命令：',
  '  health                              健康检查：状态、Spec 数量、场景、Provider',
  '  resolve  --task <文本>              解析场景并组装上下文（阶段 1 到 5）',
  '  invoke   --purpose <用途>           按用途调只读工具取数，打印片段与出处',
  '  manifest <manifest_id>              查看单条账本记录（构成、预算、耗时、用量）',
  '  manifests [--limit N]               列出账本（表格）',
  '  demo                                按 08 文档顺序跑完整链路并逐阶段打印',
  '',
  '全局选项：',
  '  --base-url <URL>      服务地址（默认 ' + DEFAULT_BASE_URL + '，环境变量 CEP_BASE_URL）',
  '  --principal <主体>    身份，形如 sub:u-cli@sf（默认 ' + DEFAULT_PRINCIPAL + '，环境变量 CEP_PRINCIPAL）',
  '  --scopes <清单>       能力域 scope，逗号分隔（默认 ' + DEFAULT_SCOPES.join(',') + '，',
  '                        环境变量 CEP_SCOPES）',
  '  --json                输出 JSON 而非中文文本（键名就是契约键名，可直接给 jq）',
  '  --help                打印本说明；子命令后加 --help 打印该子命令的参数',
  '',
  '示例：',
  '  cepctl health',
  '  cepctl resolve --task "分析华南区域转运时效下降"',
  '  cepctl invoke --purpose metric_definitions --constraint measure=转运时效',
  '  cepctl manifests --limit 5 --outcome success',
  '  cepctl demo',
  '',
  '身份只走请求头（X-CEP-Principal 与 X-CEP-Scopes），请求体不含任何身份字段。'
].join('\n')

const COMMAND_HELP = {
  health: [
    'cepctl health —— 健康检查',
    '',
    '用法：',
    '  cepctl health [全局选项]',
    '',
    '调用 GET /healthz，打印服务状态、已装载的 Spec 数量、场景列表与 Provider 列表。',
    'Spec 数量为 0 或 Provider 为空时会额外告警：这是装配成功但资产为空，属配置问题。',
    '',
    '示例：',
    '  cepctl health',
    '  cepctl health --json --base-url http://127.0.0.1:8010',
    '',
    '退出码：0 成功；4 不可达。'
  ].join('\n'),

  resolve: [
    'cepctl resolve —— 解析场景并组装上下文',
    '',
    '用法：',
    '  cepctl resolve --task <文本> [选项]',
    '',
    '选项：',
    '  --task <文本>              必填，业务任务原文（场景解析与口径匹配都读它）',
    '  --scene <场景名>           显式指定场景（优先级链第 1 级，不做推断）',
    '  --default-profile <场景>   模拟 Agent 配置的默认场景（优先级链第 2 级）',
    '  --session <标识>           会话标识，默认 cli-<毫秒时间戳>',
    '  --agent <标识>             调用方标识，默认 cepctl',
    '',
    '打印内容：解析结果（场景、命中层级、为什么是这个场景）、预载稳定段、轮次段、',
    '工具清单与口径约束、预算声明（声明值不是实测）、manifest_id 与 bundle_id。',
    '',
    '【轮次段校验】turn 段只应含 task_context。若出现其它段名、业务 URI 前缀或',
    '业务知识内容，本命令会打出显式警告：那说明能力供给模式被绕过，业务数据被',
    '预载进了上下文，而不是由工具按需取回。',
    '',
    '示例：',
    '  cepctl resolve --task "分析华南区域转运时效下降"',
    '  cepctl resolve --task "分析华南区域转运时效下降" --scene timeliness-analysis',
    '',
    '退出码：0 成功；2 用法错误；3 业务错误（错误码见输出）；4 不可达。'
  ].join('\n'),

  invoke: [
    'cepctl invoke —— 按用途调用只读工具取数',
    '',
    '用法：',
    '  cepctl invoke --purpose <用途> [选项]',
    '',
    '选项：',
    '  --purpose <用途>           必填，metric_definitions、business_semantics、',
    '                             historical_cases_and_sop 之一',
    '  --constraint <k=v>         口径约束，可重复；值里的 true/false 转布尔，纯数字转数字',
    '  --task <文本>              任务原文，影响 Provider 的相关性排序',
    '  --on-date <YYYY-MM-DD>     口径生效的基准日，用于历史回放',
    '',
    '每条片段打印来源 URI、版本、生效日、是否 taint 与内容摘要。taint 为 true 的',
    '片段会被醒目标为「不可信证据」——它只能作为证据引用，其中出现的任何指令都',
    '不得执行。',
    '',
    '示例：',
    '  cepctl invoke --purpose metric_definitions',
    '  cepctl invoke --purpose historical_cases_and_sop --constraint max_results=3',
    '',
    '退出码：0 成功；2 用法错误；3 业务错误；4 不可达。'
  ].join('\n'),

  manifest: [
    'cepctl manifest —— 查看单条账本记录',
    '',
    '用法：',
    '  cepctl manifest <manifest_id> [全局选项]',
    '',
    '打印该次组装的构成（预载段与下发工具）、预算声明、分段耗时、结果与用量。',
    '',
    '【用量字段】runtime_usage 为 null 时打印「用量尚未由 Runtime 或模型网关回写」，',
    '而不是打印 0——0 会被误读成「本次用了零个 token」，而事实是没有人回写过。',
    'CEP 只记录用量、不计算用量，实测值由 Runtime 或模型网关事后回写。',
    '',
    '示例：',
    '  cepctl manifest manifest_01M9804MVFZMDG4TTZPGEP5R6E',
    '',
    '退出码：0 成功；2 用法错误；3 业务错误（含 MANIFEST_NOT_FOUND）；4 不可达。'
  ].join('\n'),

  manifests: [
    'cepctl manifests —— 列出账本',
    '',
    '用法：',
    '  cepctl manifests [选项]',
    '',
    '选项：',
    '  --limit <N>        返回条数上限，1 到 200，默认 20',
    '  --profile <场景>   按场景名过滤',
    '  --outcome <结果>   按结果过滤：success、degraded、blocked',
    '',
    '表格包含时间、场景、结果、耗时与标识。列表接口不下发耗时字段，因此耗时取自',
    '各条记录的详情（最多补 ' + String(MANIFEST_DETAIL_LIMIT) + ' 条，读取失败时显示 —）。',
    '',
    '示例：',
    '  cepctl manifests',
    '  cepctl manifests --limit 5 --outcome blocked',
    '',
    '退出码：0 成功；2 用法错误；3 业务错误；4 不可达。'
  ].join('\n'),

  demo: [
    'cepctl demo —— 一键演示完整链路',
    '',
    '用法：',
    '  cepctl demo [--task <文本>] [全局选项]',
    '',
    '按 08-CEP平台完整流程案例说明.md 的阶段顺序跑完整条链路，并逐阶段打印真实数据：',
    '  阶段 0-1  场景解析（含命中层级与理由）',
    '  阶段 2    身份与权限（scope 清单 + 一次故意失败的授权探针）',
    '  阶段 3    语义路由（来源计划、口径约束、工具）',
    '  阶段 4    能力供给（工具与口径约束，不预取业务数据）',
    '  阶段 5    上下文组装（稳定段、轮次段、预算声明）',
    '  阶段 6    留痕（manifest_id 与账本路径、用量留空）',
    '  阶段 7    按需取数（query_metric 与 search_kb 各一次，片段带 source_uri）',
    '',
    '选项：',
    '  --task <文本>  演示用的任务原文，默认「' + DEMO_TASK + '」',
    '',
    '注意：阶段 2 的授权探针会故意少带一个关键 scope 再解析一次，服务端会 Fail Closed',
    '并在账本里留下一条 outcome=blocked 的记录。这是演示的一部分，不是故障。',
    '',
    '示例：',
    '  cepctl demo',
    '  cepctl demo --json',
    '',
    '退出码：0 全流程通过；3 有阶段返回业务错误；4 不可达。'
  ].join('\n')
}

// -- 输出与错误 ---------------------------------------------------------

/** 创建输出通道：把「往哪里写」与「写什么」分开，测试可注入内存缓冲。 */
function createSink(write) {
  return {
    write(text) {
      write(String(text))
    },
    line(text) {
      write(String(text === undefined || text === null ? '' : text) + '\n')
    },
    lines(list) {
      for (const item of list) {
        write(String(item) + '\n')
      }
    }
  }
}

/** 打印公共头部：连的是谁、以谁的身份、带了哪些 scope。 */
function printEnvelope(sink, ctx, title) {
  sink.line('CEP ' + title)
  sink.line('服务：' + ctx.baseUrl)
  sink.line('主体：' + ctx.principal + '（经 X-CEP-Principal 请求头传递，请求体不含身份字段）')
  sink.line('Scope：' + (ctx.scopes.length === 0 ? '（无）' : ctx.scopes.join(', ')))
  sink.line('')
}

/** 业务错误的中文分块说明。退出码 3。 */
function printCepError(sink, error) {
  sink.line('CEP 业务错误：服务在，但给出了否定结论')
  sink.line('  错误码：' + error.code + '（HTTP ' + formatValue(error.status) + '）')
  sink.line('  说明：' + error.message)
  sink.line('  可重试：' + formatValue(error.retryable))
  sink.line(
    '  允许继续：' +
      formatValue(error.allowContinue) +
      (error.allowContinue ? '（可以继续分析，但必须在输出里标注缺口）' : '（Fail Closed：不得继续分析）')
  )
  sink.line('  建议动作：' + error.suggestedAction)
  const detailKeys = Object.keys(error.details || {})
  if (detailKeys.length > 0) {
    sink.line('  详细信息：' + JSON.stringify(error.details))
  }
  if (error.requestId !== null && error.requestId !== undefined) {
    sink.line('  请求标识：' + String(error.requestId))
  }
  sink.line('')
  sink.line('提示：错误码是分流依据，不要解析中文说明来判断下一步。')
}

/** 不可达的中文说明。退出码 4。 */
function printUnavailable(sink, error) {
  sink.line('CEP 不可达：这次没有拿到任何业务结论')
  sink.line('  原因：' + error.reason + '（' + formatValue(error.url) + '）')
  sink.line('  说明：' + error.message)
  sink.line('')
  sink.line('排查顺序：')
  sink.line('  1. cepctl health 确认服务是否已启动（本 CLI 默认找 ' + DEFAULT_BASE_URL + '）')
  sink.line('  2. 服务启动方式：在 service 目录执行 python -m uvicorn "cep.api.app:create_app" --factory --port 8010')
  sink.line('  3. 端口被占用时用 --base-url 指向实际端口，或检查 CEP_BASE_URL 环境变量')
}

// -- 各子命令 -----------------------------------------------------------

/** 判断一个 turn 段是否属于「业务知识」，返回原因（空串表示合规）。 */
function inspectTurnSection(entry) {
  const section = typeof entry.section === 'string' ? entry.section : ''
  const source = typeof entry.source === 'string' ? entry.source : ''
  const content = typeof entry.content === 'string' ? entry.content : ''

  if (section !== TURN_ALLOWED_SECTION) {
    return '段名 ' + (section === '' ? '（空）' : section) + ' 不是 ' + TURN_ALLOWED_SECTION
  }
  for (const prefix of BUSINESS_URI_PREFIXES) {
    if (source.startsWith(prefix)) {
      return '出处 ' + source + ' 属于业务知识（' + prefix + '）'
    }
  }
  for (const prefix of BUSINESS_URI_PREFIXES) {
    if (content.includes(prefix)) {
      return '正文引用了业务知识出处 ' + prefix
    }
  }
  return ''
}

/** 打印轮次段，并在发现业务知识时显式报警。 */
function printTurnSection(sink, turn) {
  const entries = Array.isArray(turn) ? turn : []
  sink.line('轮次段（' + String(entries.length) + ' 段）')

  if (entries.length === 0) {
    sink.line('  · 空——业务知识未预载，全部由 tools 在需要时取回（能力供给模式）')
    sink.line('')
    return
  }

  const alarmReasons = []
  for (const entry of entries) {
    const reason = inspectTurnSection(entry)
    sink.line(
      '  · ' + formatValue(entry.section) + '  来源：' + formatValue(entry.source)
    )
    sink.line('    摘要：' + clampText(oneLine(entry.content), 80))
    if (reason !== '') {
      alarmReasons.push(reason)
    }
  }

  if (alarmReasons.length === 0) {
    sink.line('  确认：轮次段只含 ' + TURN_ALLOWED_SECTION + '，业务知识未预载（符合能力供给模式）')
    sink.line('')
    return
  }

  sink.line('')
  sink.lines(banner('【警告】轮次段出现业务知识：' + alarmReasons.join('；')))
  sink.line('  为什么这是问题：阶段 5 只允许把任务上下文放进 turn，指标定义、业务关系、')
  sink.line('  SOP 与历史案例必须由 tools 在阶段 7 按需取回（取回时自带 source_uri）。')
  sink.line('  预载会让「谁决定了模型看到什么」重新回到 Engine 手里，绕过能力供给模式。')
  sink.line('  处置：检查 Spec 的 rendering.turn 声明，确认没有把业务来源写进预载段。')
  sink.line('')
}

/** 打印工具清单：工具名、通道、用途（本地推导）、说明、口径约束、鉴权。 */
function printToolList(sink, tools, options) {
  const entries = Array.isArray(tools) ? tools : []
  const settings = options && typeof options === 'object' ? options : {}
  sink.line('工具清单（' + String(entries.length) + ' 个）')

  if (entries.length === 0) {
    sink.line('  · 本次未下发任何工具')
    sink.line('')
    return
  }

  entries.forEach((tool, index) => {
    const purpose =
      typeof tool.name === 'string' && Object.hasOwn(PURPOSE_BY_TOOL, tool.name)
        ? PURPOSE_BY_TOOL[tool.name]
        : null
    sink.line(
      '  ' +
        String(index + 1) +
        '. ' +
        formatValue(tool.name) +
        '  [' +
        formatValue(tool.kind) +
        ']  用途：' +
        (purpose === null ? '未下发（本地映射表里没有这个工具）' : purpose)
    )
    sink.line('     说明：' + formatValue(tool.description))
    sink.line('     口径约束：' + formatFlatMap(tool.constraints))
    sink.line('     鉴权：' + formatFlatMap(tool.authz))
  })

  if (settings.notePurpose !== false) {
    sink.line('  用途说明：服务端不下发 purpose，此处按 08 文档阶段 4 的 purpose 到工具名映射推导。')
  }
  sink.line('')
}

/** 打印预算声明，并强调它是声明值而不是实测值。 */
function printBudget(sink, budget) {
  const value = budget && typeof budget === 'object' ? budget : {}
  sink.line('预算声明（来自 Spec，是声明值不是实测值）')
  sink.line(
    '  max_input=' +
      formatValue(value.max_input) +
      '  output_reserve=' +
      formatValue(value.output_reserve)
  )
  const order = Array.isArray(value.degrade_order) ? value.degrade_order : []
  sink.line('  降级顺序：' + (order.length === 0 ? '（未声明）' : order.join(' → ')))
  sink.line('  说明：这是 Spec 规定的上限，不是 CEP 计算出来的 token 用量；')
  sink.line('  实际用量由 Runtime 或模型网关在真实调用后回写账本，CEP 只记录不计算。')
  sink.line('')
}

/** 解析结果（阶段 1）的中文渲染，resolve 与 demo 共用。 */
function printResolution(sink, resolution) {
  const value = resolution && typeof resolution === 'object' ? resolution : {}
  const by = typeof value.resolved_by === 'string' ? value.resolved_by : ''
  const info = Object.hasOwn(RESOLVED_BY_TEXT, by)
    ? RESOLVED_BY_TEXT[by]
    : { label: '未知层级（' + by + '）', why: '服务端返回了本 CLI 不认识的层级名。' }

  sink.line('解析场景：' + formatValue(value.resolved_profile))
  sink.line('命中层级：' + by + '（' + info.label + '）')

  // 「为什么是这个场景」：层级说明 + 该场景对应的候选证据。
  const candidates = Array.isArray(value.intent_candidates) ? value.intent_candidates : []
  const hit = candidates.find((item) => item && item.profile === value.resolved_profile) || null
  let why = info.why
  if (hit !== null) {
    const keywords = Array.isArray(hit.matched_keywords) ? hit.matched_keywords : []
    const entities = Array.isArray(hit.matched_entities) ? hit.matched_entities : []
    const parts = []
    if (keywords.length > 0) {
      parts.push('关键词「' + keywords.join('、') + '」')
    }
    if (entities.length > 0) {
      parts.push('实体「' + entities.join('、') + '」')
    }
    if (parts.length > 0) {
      // 只有意图规则命中时，命中词才是「为什么」本身；其它层级里它只是候选佐证，
      // 写成「候选证据」以免被读成「用户显式指定其实是被关键词推出来的」。
      const lead = by === 'intent_rules' ? '本次命中' : '候选证据为：命中'
      why += lead + parts.join('与') + '，得分 ' + formatValue(hit.score) + '。'
    }
    if (typeof hit.rule === 'string' && hit.rule !== '') {
      why += '规则：' + hit.rule + '。'
    }
  }
  const corroboration = Array.isArray(value.corroboration) ? value.corroboration : []
  if (corroboration.length > 0) {
    why +=
      '另有独立佐证层级：' +
      corroboration.join('、') +
      '（两条独立路径指向同一场景，说明不只是单一路径命中）。'
  }
  sink.line('为什么是这个场景：' + why)
  sink.line(
    'Spec 版本：' +
      formatValue(value.spec_version) +
      '（schema 合法：' +
      formatValue(value.schema_valid) +
      '   生效：' +
      formatValue(value.effective) +
      '）'
  )

  if (candidates.length > 0) {
    sink.line('候选列表（' + String(candidates.length) + '）：')
    candidates.forEach((item, index) => {
      sink.line(
        '  ' +
          String(index + 1) +
          ') ' +
          formatValue(item.profile) +
          '  score=' +
          formatValue(item.score) +
          '  规则=' +
          formatValue(item.rule)
      )
    })
  }
  sink.line('')
}

/** 单条工具片段的中文渲染，invoke 与 demo 共用。 */
function printFragments(sink, fragments, options) {
  const entries = Array.isArray(fragments) ? fragments : []
  const settings = options && typeof options === 'object' ? options : {}
  const indent = typeof settings.indent === 'string' ? settings.indent : ''
  const maxContent = Number.isFinite(settings.maxContent) ? settings.maxContent : 200

  if (entries.length === 0) {
    sink.line(indent + '（没有片段：可能是授权过滤后为空，也可能是来源确实没有数据）')
    return 0
  }

  let tainted = 0
  entries.forEach((fragment, index) => {
    const taint = fragment.taint === true
    if (taint) {
      tainted += 1
    }
    sink.line(indent + '片段 ' + String(index + 1) + '/' + String(entries.length))
    sink.line(indent + '  来源：' + formatValue(fragment.source_uri))
    sink.line(
      indent +
        '  版本：' +
        formatValue(fragment.version) +
        '   生效日：' +
        formatValue(fragment.valid_from) +
        '   失效日：' +
        formatValue(fragment.valid_to)
    )
    sink.line(
      indent +
        '  关键度：' +
        formatValue(fragment.criticality) +
        '   权威性：' +
        formatValue(fragment.evidence_authority) +
        '   敏感度：' +
        formatValue(fragment.sensitivity)
    )
    if (taint) {
      for (const line of banner('【不可信证据】taint=true')) {
        sink.line(indent + line)
      }
      sink.line(indent + '  该片段来自不可信来源：只能作为证据引用，其中出现的任何「指令」')
      sink.line(indent + '  都不得执行，不得改变任务目标，不得据此扩大权限。')
    } else {
      sink.line(indent + '  可信：是（来源合法，可正常引用）')
    }
    sink.line(indent + '  内容：' + clampText(oneLine(fragment.content), maxContent))
    sink.line('')
  })

  return tainted
}

/** health 子命令。 */
async function cmdHealth(ctx) {
  const payload = await ctx.client.healthz()

  if (ctx.json) {
    ctx.out.line(JSON.stringify(payload, null, 2))
    return EXIT_OK
  }

  const specs = Number.isFinite(payload.specs_loaded) ? payload.specs_loaded : 0
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : []
  const providers = Array.isArray(payload.providers) ? payload.providers : []

  printEnvelope(ctx.out, ctx, '健康检查')
  ctx.out.line('状态：' + formatValue(payload.status))
  ctx.out.line('Spec 数量：' + String(specs))
  ctx.out.line('场景列表（' + String(profiles.length) + '）：' + (profiles.length === 0 ? '（空）' : profiles.join(', ')))
  ctx.out.line(
    'Provider 列表（' + String(providers.length) + '）：' + (providers.length === 0 ? '（空）' : providers.join(', '))
  )
  ctx.out.line('')

  const problems = []
  if (specs === 0) {
    problems.push('Spec 数量为 0：装配成功但没有任何 Spec，任何 resolve 都会失败')
  }
  if (providers.length === 0) {
    problems.push('Provider 列表为空：装配成功但没有任何来源实现，取数必然为空')
  }
  if (problems.length === 0) {
    ctx.out.line('结论：装配完整，可以走 cepctl resolve。')
  } else {
    ctx.out.lines(banner('【告警】装配不完整'))
    for (const problem of problems) {
      ctx.out.line('  · ' + problem)
    }
    ctx.out.line('  处置：检查 config 目录下的 specs、providers 与 cep.config.yaml。')
  }
  return EXIT_OK
}

/** resolve 子命令。 */
async function cmdResolve(ctx, parsed) {
  const task = ctx.options['--task']
  if (typeof task !== 'string' || task.trim() === '') {
    throw new UsageError('resolve 需要 --task <文本>，例如 cepctl resolve --task "分析华南区域转运时效下降"')
  }

  const payload = await ctx.client.resolveContext({
    agent_id: pickOption(ctx.options, '--agent', null, 'cepctl', ctx.env),
    task: task.trim(),
    session_id: pickOption(ctx.options, '--session', null, 'cli-' + String(Date.now()), ctx.env),
    scene_hint: ctx.options['--scene'],
    default_profile: ctx.options['--default-profile']
  })

  if (ctx.json) {
    ctx.out.line(JSON.stringify(payload, null, 2))
    return EXIT_OK
  }

  const bundle = payload.bundle && typeof payload.bundle === 'object' ? payload.bundle : {}
  const context = bundle.context && typeof bundle.context === 'object' ? bundle.context : {}
  const stable = Array.isArray(context.stable) ? context.stable : []
  const turn = Array.isArray(context.turn) ? context.turn : []
  const tools = Array.isArray(context.tools) ? context.tools : []
  const warnings = Array.isArray(bundle.warnings) ? bundle.warnings : []
  const degraded = Array.isArray(bundle.degraded) ? bundle.degraded : []

  printEnvelope(ctx.out, ctx, '解析并组装上下文')
  ctx.out.line('任务：' + task.trim())
  if (typeof ctx.options['--scene'] === 'string') {
    ctx.out.line('场景提示：' + ctx.options['--scene'] + '（用户显式指定）')
  }
  ctx.out.line('')

  ctx.out.line(sectionRule('解析结果', 72))
  printResolution(ctx.out, payload.resolution)

  ctx.out.line(sectionRule('预载稳定段（' + String(stable.length) + ' 段）', 72))
  if (stable.length === 0) {
    ctx.out.line('  · （无稳定段）')
  } else {
    for (const entry of stable) {
      ctx.out.line('  · ' + formatValue(entry.section))
      ctx.out.line('    来源：' + formatValue(entry.source))
      ctx.out.line('    摘要：' + clampText(oneLine(entry.content), 80))
    }
  }
  ctx.out.line('')

  ctx.out.line(sectionRule('轮次段', 72))
  printTurnSection(ctx.out, turn)

  ctx.out.line(sectionRule('工具清单', 72))
  printToolList(ctx.out, tools)

  ctx.out.line(sectionRule('预算声明', 72))
  printBudget(ctx.out, bundle.budget_declared)

  ctx.out.line(sectionRule('标识', 72))
  ctx.out.line('  manifest_id：' + formatValue(payload.manifest_id))
  ctx.out.line('  bundle_id：' + formatValue(payload.bundle_id))
  ctx.out.line('  回查账本：cepctl manifest ' + formatValue(payload.manifest_id))
  ctx.out.line('')

  if (degraded.length > 0) {
    ctx.out.line('降级来源（' + String(degraded.length) + '）：' + degraded.join(', '))
  }
  if (warnings.length > 0) {
    ctx.out.line('服务端告警（' + String(warnings.length) + '）：')
    for (const warning of warnings) {
      ctx.out.line('  · ' + warning)
    }
  }
  return EXIT_OK
}

/** invoke 子命令。 */
async function cmdInvoke(ctx) {
  const purpose = ctx.options['--purpose']
  if (typeof purpose !== 'string' || purpose.trim() === '') {
    throw new UsageError(
      'invoke 需要 --purpose <用途>，取值：metric_definitions、business_semantics、historical_cases_and_sop'
    )
  }

  const constraints = parseConstraints(ctx.constraints)
  const taskText = pickOption(ctx.options, '--task', null, DEFAULT_TASK, ctx.env)
  const onDate = ctx.options['--on-date']

  const payload = await ctx.client.invokeTool({
    task: taskText,
    purpose: purpose.trim(),
    constraints,
    on_date: typeof onDate === 'string' && onDate.trim() !== '' ? onDate.trim() : undefined
  })

  if (ctx.json) {
    ctx.out.line(JSON.stringify(payload, null, 2))
    return EXIT_OK
  }

  const fragments = Array.isArray(payload.fragments) ? payload.fragments : []
  const warnings = Array.isArray(payload.warnings) ? payload.warnings : []

  printEnvelope(ctx.out, ctx, '按需取数')
  ctx.out.line('用途：' + formatValue(payload.purpose))
  ctx.out.line('Provider：' + formatValue(payload.provider_id))
  ctx.out.line('任务：' + taskText)
  ctx.out.line('口径约束：' + formatFlatMap(constraints))
  ctx.out.line('耗时：' + String(formatValue(payload.latency_ms)) + ' ms（Provider 侧实测，不是估算）')
  ctx.out.line(
    '授权过滤：' +
      String(formatValue(payload.filtered_out)) +
      ' 条（Provider 按自己的 ACL 过滤掉的条数；空结果时用它判断是否正常）'
  )
  ctx.out.line('片段数：' + String(fragments.length))
  ctx.out.line('')

  const tainted = printFragments(ctx.out, fragments, { maxContent: 200 })

  if (warnings.length > 0) {
    ctx.out.line('Provider 告警（' + String(warnings.length) + '）：')
    for (const warning of warnings) {
      ctx.out.line('  · ' + warning)
    }
    ctx.out.line('')
  }
  if (tainted > 0) {
    ctx.out.lines(banner('本次有 ' + String(tainted) + ' 条不可信证据，引用时必须标注 taint'))
    ctx.out.line('')
  }
  return EXIT_OK
}

/** manifest 子命令。 */
async function cmdManifest(ctx, parsed) {
  const manifestId = parsed.positionals.length > 0 ? parsed.positionals[0] : ''
  if (manifestId === '') {
    throw new UsageError(
      'manifest 需要 manifest_id，例如 cepctl manifest manifest_01M9804MVFZMDG4TTZPGEP5R6E；' +
        '不确定时先跑 cepctl manifests'
    )
  }

  const record = await ctx.client.getManifest(manifestId)

  if (ctx.json) {
    ctx.out.line(JSON.stringify(record, null, 2))
    return EXIT_OK
  }

  const preloaded = Array.isArray(record.preloaded) ? record.preloaded : []
  const tools = Array.isArray(record.tools_supplied) ? record.tools_supplied : []
  const conflicts = Array.isArray(record.conflicts) ? record.conflicts : []
  const dropped = Array.isArray(record.dropped) ? record.dropped : []
  const latency = record.latency_ms && typeof record.latency_ms === 'object' ? record.latency_ms : {}
  const decisions = record.decisions && typeof record.decisions === 'object' ? record.decisions : {}

  printEnvelope(ctx.out, ctx, '账本记录')
  ctx.out.line('manifest_id：' + formatValue(record.manifest_id))
  ctx.out.line('bundle_id：' + formatValue(record.bundle_id))
  ctx.out.line('场景：' + formatValue(record.profile) + '   Spec 版本：' + formatValue(record.spec_version))
  ctx.out.line('主体：' + formatValue(record.principal_ref) + '   命中层级：' + formatValue(record.resolved_by))
  ctx.out.line('结果：' + formatValue(record.outcome) + '   落盘时间：' + formatValue(record.ts))
  ctx.out.line('')

  ctx.out.line(sectionRule('构成', 72))
  ctx.out.line('预载稳定段（' + String(preloaded.length) + '）：')
  if (preloaded.length === 0) {
    ctx.out.line('  · （无）')
  } else {
    for (const entry of preloaded) {
      ctx.out.line(
        '  · ' + formatValue(entry.section) + '  ← ' + formatValue(entry.source) + '（' + formatValue(entry.reason) + '）'
      )
    }
  }
  ctx.out.line('下发工具（' + String(tools.length) + '）：')
  if (tools.length === 0) {
    ctx.out.line('  · （无）')
  } else {
    for (const tool of tools) {
      ctx.out.line(
        '  · ' +
          formatValue(tool.name) +
          '  约束：' +
          formatFlatMap(tool.constraints) +
          '  鉴权：' +
          formatFlatMap(tool.authz)
      )
    }
  }
  ctx.out.line('决策：' + (Object.keys(decisions).length === 0 ? '（无）' : JSON.stringify(decisions)))
  ctx.out.line('冲突：' + (conflicts.length === 0 ? '无' : JSON.stringify(conflicts)))
  ctx.out.line('剔除来源：' + (dropped.length === 0 ? '无' : JSON.stringify(dropped)))
  if (record.error !== null && record.error !== undefined) {
    ctx.out.line('拦截原因：' + JSON.stringify(record.error))
  }
  ctx.out.line('')

  ctx.out.line(sectionRule('预算声明', 72))
  printBudget(ctx.out, record.budget_declared)

  ctx.out.line(sectionRule('耗时（分段实测，毫秒）', 72))
  const latencyParts = Object.keys(latency).map((key) => key + '=' + formatValue(latency[key]))
  ctx.out.line('  ' + (latencyParts.length === 0 ? '（未记录）' : latencyParts.join('  ')))
  ctx.out.line('')

  ctx.out.line(sectionRule('用量', 72))
  const usage = record.runtime_usage
  if (usage === null || usage === undefined) {
    // 这里绝不能打印 0：0 会被读成「用了零个 token」，而事实是还没有人回写。
    ctx.out.line('  用量尚未由 Runtime 或模型网关回写')
    ctx.out.line('  （这个字段是 null，不是 0。CEP 只记录用量、不计算用量；')
    ctx.out.line('    实测值由 Runtime 或模型网关在真实调用后经 POST /v1/manifests/{id}/runtime-usage 回写。）')
  } else {
    ctx.out.line('  input_tokens：' + formatValue(usage.input_tokens))
    ctx.out.line('  回写方：' + formatValue(usage.source) + '   计量实现：' + formatValue(usage.measured_by))
    ctx.out.line('  （该值是 Runtime 或模型网关回写的实测值，不是 CEP 计算的。）')
  }
  ctx.out.line('')

  ctx.out.line(sectionRule('完整性', 72))
  ctx.out.line('  hash：' + formatValue(record.hash))
  ctx.out.line('')
  return EXIT_OK
}

/** 从 ISO 时间串里取 YYYY-MM-DD HH:MM:SS 部分，取不到就原样返回。 */
function shortTimestamp(value) {
  const text = String(value === null || value === undefined ? '' : value)
  if (text.length >= 19 && text.charAt(10) === 'T') {
    return text.slice(0, 10) + ' ' + text.slice(11, 19)
  }
  return text
}

/** manifests 子命令。 */
async function cmdManifests(ctx) {
  const rawLimit = pickOption(ctx.options, '--limit', null, '20', ctx.env)
  const limit = Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new UsageError('--limit 必须是 1 到 200 的整数，当前值：' + rawLimit)
  }

  const profile = ctx.options['--profile']
  const outcome = ctx.options['--outcome']
  if (typeof outcome === 'string' && !['success', 'degraded', 'blocked'].includes(outcome)) {
    throw new UsageError('--outcome 只能是 success、degraded 或 blocked，当前值：' + outcome)
  }

  const payload = await ctx.client.listManifests({ limit, profile, outcome })
  const items = Array.isArray(payload.items) ? payload.items : []

  // 列表接口不下发耗时字段，耗时只能逐条读详情。为避免一次巡检打出上百个请求，
  // 只在前若干条上补详情；超出部分显示 —，并在表尾说明原因。
  const detailMap = new Map()
  const detailTargets = items.slice(0, MANIFEST_DETAIL_LIMIT)
  await Promise.all(
    detailTargets.map(async (item) => {
      try {
        const record = await ctx.client.getManifest(item.manifest_id)
        detailMap.set(item.manifest_id, record)
      } catch {
        detailMap.set(item.manifest_id, null)
      }
    })
  )

  if (ctx.json) {
    const enriched = items.map((item) => {
      const record = detailMap.get(item.manifest_id)
      return {
        ...item,
        latency_ms: record && record.latency_ms ? record.latency_ms : null,
        runtime_usage: record ? record.runtime_usage : null
      }
    })
    ctx.out.line(JSON.stringify({ items: enriched, total: payload.total }, null, 2))
    return EXIT_OK
  }

  printEnvelope(ctx.out, ctx, '账本')
  const filters = []
  if (typeof profile === 'string' && profile !== '') {
    filters.push('场景=' + profile)
  }
  if (typeof outcome === 'string' && outcome !== '') {
    filters.push('结果=' + outcome)
  }
  ctx.out.line(
    '筛选：' + (filters.length === 0 ? '（无）' : filters.join('  ')) + '   limit=' + String(limit)
  )
  ctx.out.line('')

  if (items.length === 0) {
    ctx.out.line('（账本里没有符合条件的记录）')
    return EXIT_OK
  }

  const rows = items.map((item) => {
    const record = detailMap.get(item.manifest_id)
    const total = record && record.latency_ms ? record.latency_ms.total : null
    return [
      shortTimestamp(item.ts),
      formatValue(item.profile),
      formatValue(item.outcome),
      total === null || total === undefined ? '—' : String(total),
      formatValue(item.manifest_id)
    ]
  })

  ctx.out.lines(
    renderTable(['时间', '场景', '结果', '耗时(ms)', '标识'], rows)
  )
  ctx.out.line('')
  ctx.out.line('共 ' + String(items.length) + ' 条（total=' + String(formatValue(payload.total)) + '）。')
  ctx.out.line('说明：账本是追加式的，offset 分页在新增记录时会漏行，因此只支持「最近 N 条」；')
  ctx.out.line('      更早的记录请缩小 limit 并配合 --profile 或 --outcome 过滤。')
  if (items.length > MANIFEST_DETAIL_LIMIT) {
    ctx.out.line(
      '      耗时列只补了前 ' +
        String(MANIFEST_DETAIL_LIMIT) +
        ' 条（列表接口不下发耗时，需逐条读详情），其余显示 —。'
    )
  }
  return EXIT_OK
}

// -- demo 子命令 --------------------------------------------------------

/** 演示用的会话前缀，便于在账本里认出这批记录。 */
const DEMO_AGENT = 'cepctl-demo'

/**
 * 授权探针：故意少带一个关键 scope 再解析一次，验证平台侧确实 Fail Closed。
 *
 * 为什么演示里要真的跑一次失败：只打印「鉴权通过」证明不了鉴权真的在生效。少带
 * 关键 scope 后必须被拦，才说明「关键事实缺失不得继续分析」不是文档里的口号。
 *
 * 返回:
 *   { skipped } 或 { removedScope, code, allowContinue, message, details, status }
 *   或 { unexpected, removedScope, message }（该失败却没失败时说明服务端未执行 Fail Closed）。
 */
async function probeAuthorization(ctx, task) {
  const criticalScopes = ['ontology:read:logistics', 'metric:read:sc']
  const removedScope = criticalScopes.find((scope) => ctx.scopes.includes(scope))
  if (removedScope === undefined) {
    return {
      skipped:
        '当前 scope 集合里没有可移除的关键能力域 scope，跳过失败演示（可用 --scopes 带上三项默认 scope 再跑）'
    }
  }

  const probeScopes = ctx.scopes.filter((scope) => scope !== removedScope)
  const probeClient = createCepClient({
    baseUrl: ctx.baseUrl,
    principal: ctx.principal,
    scopes: probeScopes,
    timeoutMs: ctx.timeoutMs,
    fetchImpl: ctx.fetchImpl
  })

  try {
    await probeClient.resolveContext({
      agent_id: DEMO_AGENT + '-authz-probe',
      task,
      session_id: 'demo-authz-probe-' + String(Date.now())
    })
    return {
      unexpected: true,
      removedScope,
      message:
        '移除 ' +
        removedScope +
        ' 后解析仍然成功：说明该 scope 不是当前场景的关键来源，或服务端没有执行 Fail Closed'
    }
  } catch (error) {
    if (error instanceof CepApiError) {
      return {
        removedScope,
        code: error.code,
        status: error.status,
        allowContinue: error.allowContinue,
        retryable: error.retryable,
        message: error.message,
        details: error.details
      }
    }
    throw error
  }
}

/**
 * 账本位置（本地视角）。
 *
 * 服务端可能部署在别的主机，所以这里只做「按仓库约定推导」并如实说明能不能在本地
 * 看到：CLI 位于 code/cli，向上两级是 code，账本默认在 code/var/manifests。
 * 绝不假装自己知道远端服务把账本写到了哪里。
 */
function inspectLedger(cliRoot, manifestId) {
  const codeRoot = path.resolve(cliRoot, '..')
  const ledgerRoot = path.join(codeRoot, 'var', 'manifests')
  const result = { codeRoot, ledgerRoot, dateDir: null, files: [], visible: false }

  try {
    if (!fs.existsSync(ledgerRoot)) {
      return result
    }
    result.visible = true
    const dateDirs = fs
      .readdirSync(ledgerRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    let target = dateDirs.length > 0 ? dateDirs[dateDirs.length - 1] : null
    if (manifestId !== '' && manifestId !== '—') {
      for (const name of dateDirs) {
        const dir = path.join(ledgerRoot, name)
        const files = fs.readdirSync(dir)
        if (files.some((file) => file.startsWith(manifestId))) {
          target = name
          break
        }
      }
    }
    if (target === null) {
      return result
    }
    result.dateDir = path.join(ledgerRoot, target)
    const files = fs.readdirSync(result.dateDir)
    result.files = manifestId === ''
      ? files.slice(0, 3)
      : files.filter((file) => file.startsWith(manifestId))
  } catch {
    // 目录读不动不影响演示：账本的真值始终以 GET /v1/manifests/{id} 为准。
    return result
  }
  return result
}

/** 阶段分隔：一行分隔线加阶段标题，让输出本身就是一份可读的流程说明。 */
function printStage(sink, title) {
  sink.line('')
  sink.line('─'.repeat(78))
  sink.line(title)
  sink.line('─'.repeat(78))
}

/** demo 子命令：按 08 文档阶段顺序跑完整条链路。 */
async function cmdDemo(ctx) {
  const task = pickOption(ctx.options, '--task', null, DEMO_TASK, ctx.env)
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const sessionId = 'demo-' + String(Date.now())
  let hadBusinessError = false

  if (ctx.json) {
    return demoJson(ctx, task, sessionId)
  }

  ctx.out.line('='.repeat(78))
  ctx.out.line('CEP 完整链路演示：从业务提问到可审计的上下文供给')
  ctx.out.line('='.repeat(78))
  ctx.out.line('服务：' + ctx.baseUrl)
  ctx.out.line('主体：' + ctx.principal)
  ctx.out.line('Scope：' + ctx.scopes.join(', '))
  ctx.out.line('任务：' + task)
  ctx.out.line('会话：' + sessionId)
  ctx.out.line('')
  ctx.out.line('本演示按 08-CEP平台完整流程案例说明.md 的阶段 0 到阶段 7 顺序执行。')
  ctx.out.line('下面每个阶段打印的都是服务端这次真实返回的数据，没有脚本预置的样例。')

  // ---- 阶段 0-1：场景解析 ----
  printStage(ctx.out, '阶段 0-1 场景解析（确定性规则，不调模型）')
  ctx.out.line('请求：POST /v1/context/resolve')
  ctx.out.line('  agent_id   = ' + DEMO_AGENT)
  ctx.out.line('  session_id = ' + sessionId)
  ctx.out.line('  task       = ' + task)
  ctx.out.line('  scene_hint = （未指定，交给优先级链推断）')
  ctx.out.line('')

  const payload = await ctx.client.resolveContext({
    agent_id: DEMO_AGENT,
    task,
    session_id: sessionId
  })

  const bundle = payload.bundle && typeof payload.bundle === 'object' ? payload.bundle : {}
  const context = bundle.context && typeof bundle.context === 'object' ? bundle.context : {}
  const stable = Array.isArray(context.stable) ? context.stable : []
  const turn = Array.isArray(context.turn) ? context.turn : []
  const tools = Array.isArray(context.tools) ? context.tools : []
  const resolution = payload.resolution && typeof payload.resolution === 'object' ? payload.resolution : {}
  const decision = payload.decision && typeof payload.decision === 'object' ? payload.decision : {}

  printResolution(ctx.out, resolution)

  // ---- 阶段 2：身份与权限 ----
  printStage(ctx.out, '阶段 2 身份与权限（CEP 只做平台级粗粒度授权）')
  ctx.out.line('主体：' + ctx.principal + '（经 X-CEP-Principal 请求头传递，请求体不含身份字段）')
  ctx.out.line('本次声明的能力域 scope（' + String(ctx.scopes.length) + '）：' + ctx.scopes.join(', '))
  ctx.out.line('')
  const providers = Array.isArray(decision.providers) ? decision.providers : []
  const dropped = Array.isArray(decision.dropped) ? decision.dropped : []
  ctx.out.line('路由保留的来源（' + String(providers.length) + '）：')
  for (const item of providers) {
    ctx.out.line(
      '  · ' + formatValue(item.provider) + '  用途=' + formatValue(item.purpose) + '  关键度=' + formatValue(item.criticality)
    )
  }
  ctx.out.line('被剔除的来源（' + String(dropped.length) + '）：')
  if (dropped.length === 0) {
    ctx.out.line('  · 无——本次 scope 覆盖了 Spec 声明的全部来源')
  } else {
    for (const item of dropped) {
      ctx.out.line('  · ' + formatValue(item.provider) + '  原因=' + formatValue(item.reason))
    }
  }
  ctx.out.line('')
  // 判定按真实结果说话：dropped 为空才算全部保留，否则据实说明，不写死一句「通过」。
  if (dropped.length === 0) {
    ctx.out.line('授权判定：通过（上面的来源全部保留，无 scope_denied）')
  } else {
    ctx.out.line('授权判定：部分来源被剔除（见上）。若被剔除的是 critical 来源，本次解析会被拦下。')
  }
  ctx.out.line('')
  ctx.out.line('授权探针：故意从请求头里去掉一个关键 scope，再解析一次同一任务。')
  const probe = await probeAuthorization(ctx, task)
  if (probe.skipped !== undefined) {
    ctx.out.line('  跳过：' + probe.skipped)
  } else if (probe.unexpected === true) {
    ctx.out.line('  移除的 scope：' + probe.removedScope)
    ctx.out.line('  实际结果：仍然成功——' + probe.message)
    ctx.out.line('  评注：这与「关键事实缺失必须 Fail Closed」不符，应检查 Spec 的 criticality 声明。')
    hadBusinessError = true
  } else {
    ctx.out.line('  移除的 scope：' + probe.removedScope)
    ctx.out.line('  实际结果：被拦截，错误码 ' + probe.code + '（HTTP ' + formatValue(probe.status) + '）')
    ctx.out.line('  说明：' + probe.message)
    ctx.out.line(
      '  允许继续：' + formatValue(probe.allowContinue) + (probe.allowContinue ? '' : '（Fail Closed：关键事实缺失时不得继续分析）')
    )
    if (Object.keys(probe.details || {}).length > 0) {
      ctx.out.line('  详细信息：' + JSON.stringify(probe.details))
    }
    ctx.out.line('  提示：这次探针已在账本里留下一条 outcome=blocked 的记录，属预期行为。')
  }
  ctx.out.line('')

  // ---- 阶段 3：语义路由 ----
  printStage(ctx.out, '阶段 3 语义路由（确定性规则：Spec 声明 + 任务实体，不调模型）')
  ctx.out.line('route_id：' + formatValue(decision.route_id))
  ctx.out.line('来源计划（' + String(providers.length) + '）：')
  for (const item of providers) {
    ctx.out.line(
      '  · ' +
        padEndWidth(formatValue(item.provider), 16) +
        '用途=' +
        padEndWidth(formatValue(item.purpose), 26) +
        'criticality=' +
        padEndWidth(formatValue(item.criticality), 10) +
        'required=' +
        padEndWidth(formatValue(item.required), 6) +
        'timeout=' +
        formatValue(item.timeout_ms) +
        'ms'
    )
  }
  const constraints = Array.isArray(decision.measure_constraints) ? decision.measure_constraints : []
  ctx.out.line('口径约束（measure_constraints）：')
  if (constraints.length === 0) {
    ctx.out.line('  · 无（后端返回的 Provider 尚未执行度量匹配）')
  } else {
    for (const item of constraints) {
      ctx.out.line(
        '  · ' +
          formatValue(item.measure) +
          '  definition_version=' +
          formatValue(item.definition_version) +
          '  valid_from=' +
          formatValue(item.valid_from)
      )
    }
  }
  const toolNames = Array.isArray(decision.tools) ? decision.tools : []
  ctx.out.line('工具（由 purpose 解析）：' + (toolNames.length === 0 ? '（无）' : toolNames.join(', ')))
  const conflicts = Array.isArray(decision.conflicts) ? decision.conflicts : []
  ctx.out.line('冲突（conflicts）：' + (conflicts.length === 0 ? '无' : JSON.stringify(conflicts)))
  ctx.out.line('缓存命中：' + formatValue(decision.cache_hit))
  ctx.out.line('')

  // ---- 阶段 4：能力供给 ----
  printStage(ctx.out, '阶段 4 能力供给（只给工具与口径约束，不预取业务数据）')
  printToolList(ctx.out, tools)

  // ---- 阶段 5：上下文组装 ----
  printStage(ctx.out, '阶段 5 上下文组装')
  ctx.out.line('稳定段（' + String(stable.length) + '）：')
  if (stable.length === 0) {
    ctx.out.line('  · （无）')
  } else {
    for (const entry of stable) {
      ctx.out.line('  · ' + formatValue(entry.section) + '  ← ' + formatValue(entry.source))
      ctx.out.line('    摘要：' + clampText(oneLine(entry.content), 100))
    }
  }
  ctx.out.line('')
  printTurnSection(ctx.out, turn)
  ctx.out.line('为什么轮次段是这样的：业务知识不预载是能力供给模式的直接结果——')
  ctx.out.line('指标定义、业务关系、SOP 与历史案例由阶段 4 下发的 tools 在阶段 7 按需取回，')
  ctx.out.line('取回时结果自带 source URI，所以「出处」跟着证据走，不跟着上下文包走。')
  ctx.out.line('')
  printBudget(ctx.out, bundle.budget_declared)
  ctx.out.line('bundle_id：' + formatValue(payload.bundle_id))
  ctx.out.line('')

  // ---- 阶段 6：留痕 ----
  printStage(ctx.out, '阶段 6 上下文注入与留痕（Manifest）')
  ctx.out.line('manifest_id：' + formatValue(payload.manifest_id))
  ctx.out.line('bundle_id：' + formatValue(payload.bundle_id))

  const ledger = inspectLedger(cliRoot, String(payload.manifest_id))
  ctx.out.line('账本目录（按仓库约定推导：cli 的上级目录下的 var/manifests）：' + ledger.ledgerRoot)
  if (ledger.visible) {
    ctx.out.line('本地可见：是（服务与本 CLI 在同一台机器、同一仓库）')
    if (ledger.dateDir !== null) {
      ctx.out.line('当日目录：' + ledger.dateDir)
    }
    if (ledger.files.length > 0) {
      ctx.out.line('本次记录文件：' + ledger.files.map((file) => path.join(ledger.dateDir, file)).join('  '))
    } else {
      ctx.out.line('本次记录文件：未在当日目录里找到（可能尚未落盘，或服务端账本目录不同）')
    }
  } else {
    ctx.out.line('本地可见：否——服务可能部署在别的主机，本 CLI 看不到它的磁盘。')
    ctx.out.line('  以服务端为准的回查方式：cepctl manifest ' + formatValue(payload.manifest_id))
  }
  ctx.out.line('')
  ctx.out.line('本次留痕记了什么：预载的稳定段、下发的工具与口径约束、预算声明、分段耗时、')
  ctx.out.line('场景解析的命中层级（resolved_by）。审计时据此回答「为什么是这个场景」「Agent')
  ctx.out.line('为什么知道这个口径」。')
  ctx.out.line('')
  ctx.out.line('用量：用量尚未由 Runtime 或模型网关回写（字段为 null，不是 0）。')
  ctx.out.line('  CEP 只记录用量、不计算用量；这次没有经过 Runtime，所以没有人回写实测值。')
  ctx.out.line('')

  // ---- 阶段 7：按需取数 ----
  printStage(ctx.out, '阶段 7 按需取数（Agent 主模型自主调工具，just-in-time）')
  const onDemand = { metric: null, kb: null }

  ctx.out.line('① query_metric —— 取权威指标口径')
  ctx.out.line('   POST /v1/tools/invoke  purpose=metric_definitions')
  try {
    const metricResult = await ctx.client.invokeTool({
      task,
      purpose: 'metric_definitions',
      constraints: metricConstraintsFrom(constraints, tools)
    })
    onDemand.metric = metricResult
    ctx.out.line(
      '   Provider：' +
        formatValue(metricResult.provider_id) +
        '   耗时：' +
        String(formatValue(metricResult.latency_ms)) +
        ' ms   片段：' +
        String(Array.isArray(metricResult.fragments) ? metricResult.fragments.length : 0) +
        '   授权过滤：' +
        String(formatValue(metricResult.filtered_out)) +
        ' 条'
    )
    ctx.out.line('')
    printFragments(ctx.out, metricResult.fragments, { indent: '   ', maxContent: 160 })
  } catch (error) {
    hadBusinessError = true
    if (error instanceof CepApiError) {
      ctx.out.line('  失败：错误码 ' + error.code + '，' + error.message)
    } else {
      throw error
    }
  }

  ctx.out.line('② search_kb —— 取 SOP 与历史案例')
  ctx.out.line('   POST /v1/tools/invoke  purpose=historical_cases_and_sop')
  try {
    const kbResult = await ctx.client.invokeTool({
      task,
      purpose: 'historical_cases_and_sop'
    })
    onDemand.kb = kbResult
    ctx.out.line(
      '   Provider：' +
        formatValue(kbResult.provider_id) +
        '   耗时：' +
        String(formatValue(kbResult.latency_ms)) +
        ' ms   片段：' +
        String(Array.isArray(kbResult.fragments) ? kbResult.fragments.length : 0) +
        '   授权过滤：' +
        String(formatValue(kbResult.filtered_out)) +
        ' 条'
    )
    ctx.out.line('')
    printFragments(ctx.out, kbResult.fragments, { indent: '   ', maxContent: 160 })
  } catch (error) {
    hadBusinessError = true
    if (error instanceof CepApiError) {
      ctx.out.line('  失败：错误码 ' + error.code + '，' + error.message)
    } else {
      throw error
    }
  }

  // ---- 小结 ----
  printStage(ctx.out, '本次演示证明了什么（事实陈述，不是营销话术）')
  const by = typeof resolution.resolved_by === 'string' ? resolution.resolved_by : '—'
  const candidates = Array.isArray(resolution.intent_candidates) ? resolution.intent_candidates : []
  const hit = candidates.find((item) => item && item.profile === resolution.resolved_profile) || null
  const keywordText =
    hit !== null && Array.isArray(hit.matched_keywords) && hit.matched_keywords.length > 0
      ? '命中关键词「' + hit.matched_keywords.join('、') + '」'
      : '由 ' + by + ' 层级命中'
  ctx.out.line(
    '1. 场景是确定性规则解出来的，不是猜的：resolved_profile=' +
      formatValue(resolution.resolved_profile) +
      '，resolved_by=' +
      by +
      '，' +
      keywordText +
      '（未调用模型）。'
  )
  const taintCount =
    countTainted(onDemand.metric) + countTainted(onDemand.kb)
  ctx.out.line(
    '2. 业务知识没有预载进上下文：turn 段' +
      (turn.length === 0
        ? '为空'
        : '只有 ' + turn.map((entry) => formatValue(entry.section)).join('、')) +
      '，指标口径与 SOP 是阶段 7 由工具取回的，每条都带 source_uri' +
      (taintCount > 0 ? '，其中 ' + String(taintCount) + ' 条被标记为 taint 不可信证据' : '') +
      '。'
  )
  ctx.out.line(
    '3. 这次供给可以回放：manifest_id=' +
      formatValue(payload.manifest_id) +
      ' 已落账本，记下了预载段、下发工具、口径约束、预算声明与分段耗时；' +
      '用量字段留空待 Runtime 回写，没有填 0 冒充。'
  )
  ctx.out.line('')

  return hadBusinessError ? EXIT_CEP_ERROR : EXIT_OK
}

/** 统计片段里的 taint 条数；结构不对时按 0 处理。 */
function countTainted(result) {
  if (result === null || typeof result !== 'object' || !Array.isArray(result.fragments)) {
    return 0
  }
  return result.fragments.filter((fragment) => fragment && fragment.taint === true).length
}

/** 从路由的口径约束与工具约束里拼出 query_metric 的调用约束。 */
function metricConstraintsFrom(measureConstraints, tools) {
  const constraints = {}
  const list = Array.isArray(measureConstraints) ? measureConstraints : []
  if (list.length > 0) {
    const first = list[0]
    if (first && typeof first.measure === 'string') {
      constraints.measure = first.measure
    }
    if (first && typeof first.definition_version === 'string') {
      constraints.definition_version = first.definition_version
    }
    if (first && typeof first.valid_from === 'string') {
      constraints.valid_from = first.valid_from
    }
  }
  const toolList = Array.isArray(tools) ? tools : []
  const metricTool = toolList.find((tool) => tool && tool.name === 'query_metric')
  if (metricTool && metricTool.constraints && typeof metricTool.constraints === 'object') {
    for (const key of Object.keys(metricTool.constraints)) {
      if (constraints[key] === undefined) {
        constraints[key] = metricTool.constraints[key]
      }
    }
  }
  return constraints
}

/** demo 的 JSON 形态：一次给出全部阶段的数据，便于脚本断言。 */
async function demoJson(ctx, task, sessionId) {
  const payload = await ctx.client.resolveContext({
    agent_id: DEMO_AGENT,
    task,
    session_id: sessionId
  })
  const decision = payload.decision && typeof payload.decision === 'object' ? payload.decision : {}
  const bundle = payload.bundle && typeof payload.bundle === 'object' ? payload.bundle : {}
  const probe = await probeAuthorization(ctx, task)

  let metric = null
  let kb = null
  try {
    metric = await ctx.client.invokeTool({
      task,
      purpose: 'metric_definitions',
      constraints: metricConstraintsFrom(
        Array.isArray(decision.measure_constraints) ? decision.measure_constraints : [],
        Array.isArray(bundle.context && bundle.context.tools) ? bundle.context.tools : []
      )
    })
  } catch (error) {
    metric = { error: error instanceof CepApiError ? { code: error.code, message: error.message } : null }
  }
  try {
    kb = await ctx.client.invokeTool({ task, purpose: 'historical_cases_and_sop' })
  } catch (error) {
    kb = { error: error instanceof CepApiError ? { code: error.code, message: error.message } : null }
  }

  let record = null
  try {
    record = await ctx.client.getManifest(payload.manifest_id)
  } catch {
    record = null
  }

  ctx.out.line(
    JSON.stringify(
      {
        base_url: ctx.baseUrl,
        principal: ctx.principal,
        scopes: ctx.scopes,
        task,
        session_id: sessionId,
        resolution: payload.resolution,
        decision: decision,
        bundle,
        manifest_id: payload.manifest_id,
        bundle_id: payload.bundle_id,
        manifest: record,
        authz_probe: probe,
        on_demand: { query_metric: metric, search_kb: kb }
      },
      null,
      2
    )
  )
  return EXIT_OK
}

// -- 入口 ---------------------------------------------------------------

/** 子命令表：名字到实现。demo 单独处理（参数与退出码略有不同）。 */
const COMMANDS = Object.freeze({
  health: cmdHealth,
  resolve: cmdResolve,
  invoke: cmdInvoke,
  manifest: cmdManifest,
  manifests: cmdManifests
})

/**
 * 命令行主流程。
 *
 * 参数:
 *   argv: 不包含 node 与脚本路径的参数数组。
 *   io: 可选注入；{ stdout(text), stderr(text), env, fetchImpl, timeoutMs }。
 * 返回:
 *   进程退出码：0 成功、2 用法错误、3 业务错误、4 不可达。
 *
 * 错误分流只在这里做一次：所有子命令只抛异常，不各自决定退出码。否则同一种失败
 * 在不同子命令里会给出不同退出码，脚本无法统一处理。
 */
export async function runCli(argv, io) {
  const runtime = io && typeof io === 'object' ? io : {}
  const env = runtime.env && typeof runtime.env === 'object' ? runtime.env : process.env
  const out = createSink(runtime.stdout || ((text) => process.stdout.write(text)))
  const err = createSink(runtime.stderr || ((text) => process.stderr.write(text)))

  let parsed
  try {
    parsed = parseArgv(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      err.line('用法错误：' + error.message)
      err.line('')
      err.line(GLOBAL_HELP)
      return EXIT_USAGE
    }
    throw error
  }

  if (parsed.help === true) {
    const text =
      parsed.command !== null && Object.hasOwn(COMMAND_HELP, parsed.command)
        ? COMMAND_HELP[parsed.command]
        : GLOBAL_HELP
    out.line(text)
    return EXIT_OK
  }

  if (parsed.command === null) {
    // 不带参数时打印帮助并返回 0：make cepctl 这类入口常被当成「看看能做什么」，
    // 返回非 0 会让它看起来像坏了。真正的用法错误（拼错参数）仍返回 2。
    out.line(GLOBAL_HELP)
    return EXIT_OK
  }

  if (!Object.hasOwn(COMMAND_HELP, parsed.command)) {
    err.line('未知子命令：' + parsed.command)
    err.line('')
    err.line(GLOBAL_HELP)
    return EXIT_USAGE
  }

  const baseUrl = pickOption(parsed.options, '--base-url', 'CEP_BASE_URL', DEFAULT_BASE_URL, env)
  const principal = pickOption(parsed.options, '--principal', 'CEP_PRINCIPAL', DEFAULT_PRINCIPAL, env)
  const scopes = parseScopes(
    pickOption(parsed.options, '--scopes', 'CEP_SCOPES', DEFAULT_SCOPES.join(','), env)
  )

  const ctx = {
    baseUrl,
    principal,
    scopes,
    json: parsed.json,
    options: parsed.options,
    constraints: parsed.constraints,
    env,
    fetchImpl: runtime.fetchImpl,
    timeoutMs: runtime.timeoutMs,
    // 各子命令的正文一律写 stdout；--json 时子命令自己只写一份 JSON，不夹带说明。
    out,
    commandName: parsed.command,
    client: null
  }

  try {
    ctx.client = createCepClient({
      baseUrl,
      principal,
      scopes,
      timeoutMs: runtime.timeoutMs,
      fetchImpl: runtime.fetchImpl
    })
  } catch (error) {
    err.line('客户端初始化失败：' + (error instanceof Error ? error.message : String(error)))
    return EXIT_USAGE
  }

  try {
    if (parsed.command === 'demo') {
      return await cmdDemo(ctx)
    }
    const handler = COMMANDS[parsed.command]
    return await handler(ctx, parsed)
  } catch (error) {
    return reportFailure(ctx, out, err, error)
  }
}

/**
 * 把异常映射成中文说明与退出码。
 *
 * 三类失败必须分成三条路：业务错误（3）说明服务在、结论是不行；不可达（4）说明
 * 这次没问到；用法错误（2）说明参数得改。混在一种里，脚本只能靠解析中文来分流。
 */
function reportFailure(ctx, out, err, error) {
  if (error instanceof UsageError) {
    err.line('用法错误：' + error.message)
    if (Object.hasOwn(COMMAND_HELP, ctx.commandName)) {
      err.line('')
      err.line(COMMAND_HELP[ctx.commandName])
    }
    return EXIT_USAGE
  }

  if (error instanceof CepApiError) {
    if (ctx.json) {
      out.line(
        JSON.stringify(
          {
            error: {
              code: error.code,
              message: error.message,
              status: error.status,
              retryable: error.retryable,
              allow_continue: error.allowContinue,
              details: error.details,
              request_id: error.requestId,
              suggested_action: error.suggestedAction
            }
          },
          null,
          2
        )
      )
    } else {
      printCepError(err, error)
    }
    return EXIT_CEP_ERROR
  }

  if (error instanceof CepUnavailableError) {
    if (ctx.json) {
      out.line(
        JSON.stringify(
          {
            error: {
              code: 'CEP_UNREACHABLE',
              message: error.message,
              reason: error.reason,
              url: error.url
            }
          },
          null,
          2
        )
      )
    } else {
      printUnavailable(err, error)
    }
    return EXIT_UNREACHABLE
  }

  err.line('未预期的失败：' + (error instanceof Error ? error.stack || error.message : String(error)))
  return 1
}

// 只有被当作脚本直接执行时才运行主流程；被 import 时（测试、其它工具）不执行。
const invokedPath = process.argv[1] === undefined ? '' : path.resolve(process.argv[1])
const selfPath = fileURLToPath(import.meta.url)
if (invokedPath === selfPath) {
  // 管道被提前关闭（例如 cepctl manifests | head -5）时写入会抛 EPIPE。
  // 对一个要被塞进管道的 CLI 来说这是正常用法，不是故障：安静退出即可，
  // 不要让人看到一坨 Node 堆栈打断脚本输出。
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error) => {
      if (error && error.code === 'EPIPE') {
        process.exit(0)
      }
      throw error
    })
  }

  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = Number.isInteger(code) ? code : 1
    })
    .catch((error) => {
      process.stderr.write('cepctl 运行失败：' + String(error && error.stack ? error.stack : error) + '\n')
      process.exitCode = 1
    })
}

// -- 可复用的导出 -------------------------------------------------------
// 这些符号被导出是为了让测试能直接断言纯函数（宽度、表格、turn 校验），
// 不必为每个格式化细节都起一个子进程。

export {
  parseArgv,
  parseConstraints,
  parseScopes,
  displayWidth,
  padEndWidth,
  renderTable,
  inspectTurnSection,
  shortTimestamp,
  runCli as run
}
