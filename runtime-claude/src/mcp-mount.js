/**
 * 接入计划构建（mcp-mount）：把 Profile 的 channel_config 翻译成宿主原生接入方式。
 *
 * 【本模块要回答的唯一问题】
 * Profile 说的是「怎么接」，不是「去哪代取数」。因此本模块的产物是一份接入计划：
 *   servers        → 交给 Claude Agent SDK 的 options.mcpServers，由 SDK 自己拉起
 *                    MCP 子进程或连上已有地址；
 *   allowedTools   → 交给 options.allowedTools 的自动放行清单；
 *   skill / cli    → 交给宿主的接入说明（绝对路径已就地解析好）。
 * 本模块不发起任何取数请求，也不持有任何 Provider 凭据。这条界线是需求一的核心：
 * 给接入方式，不代取数据。
 *
 * 【为什么必须按「接入端点」聚合，而不是一个工具一条】
 * MCP server 的进程代价是按 server 计的，不是按工具计的。当前 Profile 的三个工具
 * （query_metric、query_ontology、search_kb）背后可能是同一个 MCP server；若一个
 * 工具起一个进程，就会拉起三份同样的服务，Provider 侧的会话状态被打散，退出时也
 * 更容易残留孤儿进程。因此聚合分两级：
 *   第一级：工具 → Provider（取 provider_id）；
 *   第二级：Provider → 接入端点（按 transport、command、args、env、url 的指纹）。
 * 第二级是必须的：本仓库演示期 metric_platform、ontology、rag 三个 Provider 指向
 * 同一个 mcp-server，只按 provider_id 聚合会得到三条一模一样的 stdio 描述。
 * 合并后条目名取组内字典序最小的 provider_id，被合并的 provider 记在
 * mergedProviderIds 里，既不丢信息，也不多起进程。
 *
 * 【工具白名单是安全边界，不是便利选项】
 * Claude Code 自带 Bash、Read、Write 等工具，能力足以读写本机任意文件、执行任意
 * 命令。一个做业务时效分析的 Runtime 拿到这些工具，等于把一个只读分析助手变成了
 * 一台有 shell 的机器：它可以改配置、读环境变量里的凭据、把数据写到任何地方。
 * 因此本模块的白名单是「默认拒绝」而不是「默认允许 + 排除」：
 *   tools: []               从可用工具集里整体移除宿主自带工具；
 *   disallowedTools         再把高危名单显式排除一遍（纵深防御，防止某个版本
 *                           忽略 tools 选项）；
 *   allowedTools            只自动放行 Profile 声明的 MCP 工具；
 *   canUseTool              最后一道闸：不在白名单里的一律 deny 并留下原因。
 * 四层里任何一层失效，剩下的仍能兜住。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { resolveChannelPath } from './paths.js'

/** 本运行时认识的传输方式。 */
export const MCP_TRANSPORTS = Object.freeze(['stdio', 'http'])

/** 本运行时认识的接入通道。 */
export const KNOWN_CHANNELS = Object.freeze(['mcp', 'skill', 'cli', 'http'])

/**
 * 一律拒绝的宿主自带工具清单。
 *
 * 这份名单的取舍标准是「能不能碰到本机或外部世界」：
 *   Bash / BashOutput / KillShell  能执行任意命令；
 *   Read / Write / Edit / MultiEdit / NotebookEdit  能读写任意文件；
 *   Glob / Grep                    能遍历文件系统；
 *   WebFetch / WebSearch           能绕过白名单访问外部网络；
 *   Task / Agent                   能派生不受本白名单约束的子代理。
 * 只读业务分析不需要其中任何一个：需要的数据一律经 Profile 声明的 MCP 工具取回。
 */
export const DEFAULT_DENIED_TOOLS = Object.freeze([
  'Bash',
  'BashOutput',
  'KillShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'TodoWrite',
  'AskUserQuestion'
])

/** 接入计划本身的配置错误（Profile 写法与运行时约定对不上）。 */
export class MountConfigError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'MountConfigError'
    this.details = details === undefined || details === null ? {} : details
  }
}

/**
 * 生成确定性 JSON：对象键按字典序排列，保证同一份输入逐字节相同的指纹。
 * @param {unknown} value 任意可 JSON 化的值。
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  const parts = []
  for (const key of keys) {
    parts.push(JSON.stringify(key) + ':' + canonicalJson(value[key]))
  }
  return '{' + parts.join(',') + '}'
}

/** 取一段文本的短摘要，用于给无法命名到 Provider 的接入端点起稳定名字。 */
function shortDigest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)
}

/**
 * 接入端点的短指纹（8 位十六进制）。
 *
 * 用途只有一个：当两个不同端点清洗出同一个 server 名时，用它区分开。
 * 刻意用短指纹而不是自增序号：序号依赖遍历顺序，同一份 Profile 换个顺序
 * 就会得到不同的名字，破坏「同一份配置两次构建结果一致」这条不变量。
 *
 * @param {object} config 接入描述（transport/command/args/url 等）。
 * @returns {string} 8 位小写十六进制。
 */
function shortFingerprint(config) {
  const material = JSON.stringify(config === null || config === undefined ? {} : config)
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 8)
}

/**
 * 把任意外部字符串清洗成合法的 MCP server 名。
 *
 * 为什么必须清洗：SDK 暴露给模型的工具名形如 mcp__<server>__<tool>，server 名里
 * 出现点号、斜杠、空格会让工具名变成无法引用的字符串，模型调用时必然解析失败。
 * @param {string} raw 原始名字。
 * @returns {string} 只含字母、数字、下划线、短横线的名字。
 */
export function sanitizeServerName(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const replaced = text.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  if (replaced === '') return 'mcp_' + shortDigest(text)
  return replaced
}

/**
 * 取 channel_config 里可参与聚比的字段，并折算成「接入端点指纹」。
 *
 * root_hint 不参与指纹：它只决定相对路径锚定在哪个根，不影响「是不是同一个服务」。
 * 但 command / args / url / env 必须参与：它们逐字不同就意味着不同的进程或地址。
 * @param {object} config channel_config。
 * @returns {string} 规范化 JSON 指纹。
 */
export function endpointSignature(config) {
  const source = config === null || typeof config === 'object' ? config : {}
  const env = source.env !== null && typeof source.env === 'object' && !Array.isArray(source.env)
    ? source.env
    : {}
  const args = Array.isArray(source.args) ? source.args.filter((item) => typeof item === 'string') : []
  return canonicalJson({
    transport: typeof source.transport === 'string' ? source.transport : '',
    command: typeof source.command === 'string' ? source.command : '',
    args,
    url: typeof source.url === 'string' ? source.url : '',
    env
  })
}

/** channel_config 的深比较（只比较字符串键值，够用且不引入依赖）。 */
function sameConfig(left, right) {
  return endpointSignature(left) === endpointSignature(right)
}

/**
 * 为每个工具解析出所属 Provider。
 *
 * 解析顺序：
 *   1. 工具自带 provider_id（向后兼容的可选字段，未来 Profile 可能直接给）；
 *   2. Profile.providers[] 里 channel 与 channel_config 都唯一匹配的那一条；
 *   3. 都解析不到时按接入端点指纹造一个稳定名字，仍然能聚合，只是不带 Provider 名。
 * 第 3 条不能省：Provider 视图是个可选视图，旧 Profile 没有 providers[]，此时若
 * 直接放弃聚合，就会退回「一个工具一个进程」的老路。
 * @returns {string} Provider 解析键。
 */
function resolveProviderKey(tool, providers) {
  const direct = tool.provider_id
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const matched = providers.filter(
    (provider) =>
      provider !== null &&
      typeof provider === 'object' &&
      provider.channel === tool.channel &&
      sameConfig(provider.channel_config, tool.channel_config)
  )
  if (matched.length > 0) {
    const named = matched
      .map((provider) => (typeof provider.provider_id === 'string' ? provider.provider_id.trim() : ''))
      .filter((item) => item !== '')
      .sort()
    if (named.length > 0) return named[0]
  }
  return 'endpoint_' + shortDigest(endpointSignature(tool.channel_config))
}

/**
 * 判断一个命令行参数是否像本地文件路径。
 *
 * 只看两种形态：带路径分隔符的（src/server.js、./run.sh），或以脚本后缀结尾的。
 * 其余（子命令名、开关、端口号）一律原样保留——把 --port 也当路径去拼，会得到
 * 一个不存在的绝对路径，反而把本来能跑的命令行弄坏。
 */
function looksLikePathArgument(arg) {
  if (arg === '') return false
  if (arg.startsWith('-')) return false
  if (arg.includes('/')) return true
  return arg.endsWith('.js') || arg.endsWith('.mjs') || arg.endsWith('.cjs') || arg.endsWith('.sh')
}

/**
 * 把命令行参数里的相对路径锚定到 root_hint 指定的根。
 * @param {string} arg 原始参数。
 * @param {string|undefined} rootHint Profile 给的锚点口令。
 * @returns {string} 绝对路径或原样参数。
 */
function resolveArgument(arg, rootHint) {
  if (!looksLikePathArgument(arg)) return arg
  if (isAbsolute(arg)) return arg
  return resolveChannelPath(arg, rootHint)
}

/**
 * 把 channel_config 翻译成 SDK 的 MCP server 描述。
 *
 * @param {object} config channel_config。
 * @param {object} options.providerEnv 由运行时注入给 Provider 进程的环境变量。
 * @param {string} options.rootHint 相对路径锚点。
 * @returns {object} { type:'stdio', command, args, env } 或 { type:'http', url }。
 */
export function toServerConfig(config, options) {
  const settings = options === null || options === undefined ? {} : options
  const source = config === null || typeof config === 'object' ? config : {}
  const transport = typeof source.transport === 'string' ? source.transport.trim() : ''
  if (transport === '') {
    throw new MountConfigError(
      'channel 为 mcp 的工具，channel_config.transport 必填（stdio 或 http）：' +
        '缺了它运行时不知道是拉起子进程还是连已有地址，猜错会得到一个永远连不上的挂载。',
      { channel_config: source }
    )
  }
  if (!MCP_TRANSPORTS.includes(transport)) {
    throw new MountConfigError(
      'channel_config.transport 只能是 ' + MCP_TRANSPORTS.join('、') + ' 之一，当前值：' +
        transport + '。本运行时不认识 SSE 之外的私有传输，宁可拒绝也不猜。',
      { transport }
    )
  }

  if (transport === 'http') {
    const url = typeof source.url === 'string' ? source.url.trim() : ''
    if (url === '') {
      throw new MountConfigError(
        'channel_config.transport 为 http 时 url 必填：没有地址就无法建立连接。',
        { channel_config: source }
      )
    }
    const result = { type: 'http', url }
    if (source.headers !== null && typeof source.headers === 'object' && !Array.isArray(source.headers)) {
      result.headers = {}
      for (const key of Object.keys(source.headers).sort()) {
        if (typeof source.headers[key] === 'string') result.headers[key] = source.headers[key]
      }
    }
    return result
  }

  const command = typeof source.command === 'string' ? source.command.trim() : ''
  if (command === '') {
    throw new MountConfigError(
      'channel_config.transport 为 stdio 时 command 必填：没有可执行文件就拉不起 MCP 服务端。',
      { channel_config: source }
    )
  }
  // 参数里的相对路径必须就地锚定成绝对路径。
  //
  // 为什么不能原样交给宿主：Profile 是跨机器产物，里面的 mcp-server/src/server.js
  // 是相对 cep 根写的。子进程的工作目录由宿主决定，不由本运行时决定；一旦工作目录
  // 不是 cep 根，这个相对路径就指向别处，症状是「MCP server 连上了但工具全空」或
  // 「脚本不存在」，而错误信息里只出现一个相对路径，极难归因。锚点由 root_hint 给，
  // 这正是 Profile 只下发相对路径时必须配套的那个信息。
  const rootHint = typeof source.root_hint === 'string' ? source.root_hint : undefined
  const args = Array.isArray(source.args)
    ? source.args
        .filter((item) => typeof item === 'string')
        .map((item) => resolveArgument(item, rootHint))
    : []

  // 命令可以是裸名（node）也可以是路径。裸名里 node 这一支特殊处理：Profile 是
  // 跨机器产物，写 node 表示「用宿主自己的 Node 运行时」。宿主的 PATH 里通常没有
  // node（DSH 的 Node 在独立目录下），此时用当前进程的可执行文件最稳，也最符合
  // 「用宿主原生能力」的本意。其它裸名原样交给宿主去解析，不自作主张。
  let resolvedCommand = command
  if (command === 'node' || command === 'nodejs') {
    resolvedCommand = process.execPath
  } else if (looksLikePathArgument(command) && !isAbsolute(command)) {
    // 命令本身也可能是相对路径（./bin/serve.sh）。同一条理由：锚点由 root_hint 给，
    // 不靠子进程的工作目录去碰运气。
    resolvedCommand = resolveArgument(command, rootHint)
  }

  // env 只给 Provider 进程它自己该有的东西：PATH 与 HOME 以便找到解释器与家目录，
  // 加上 Profile 声明的 env，加上运行时注入的 providerEnv。宿主凭据
  // （ANTHROPIC_API_KEY、ANTHROPIC_BASE_URL）一律不下发——Provider 不需要，给了
  // 就等于把一个只读数据源接进了模型计费的账户体系。
  const env = {}
  if (typeof process.env.PATH === 'string') env.PATH = process.env.PATH
  if (typeof process.env.HOME === 'string') env.HOME = process.env.HOME
  if (source.env !== null && typeof source.env === 'object' && !Array.isArray(source.env)) {
    for (const key of Object.keys(source.env).sort()) {
      if (typeof source.env[key] === 'string') env[key] = source.env[key]
    }
  }
  if (settings.providerEnv !== null && typeof settings.providerEnv === 'object') {
    for (const key of Object.keys(settings.providerEnv).sort()) {
      const value = settings.providerEnv[key]
      if (typeof value === 'string' && value !== '') env[key] = value
    }
  }

  return { type: 'stdio', command: resolvedCommand, args, env }
}

/**
 * 构建接入计划。
 *
 * 参数:
 *   profile: 校验过的 Profile。
 *   options.providerEnv: 注入给 Provider 进程的环境变量（不含宿主凭据）。
 *   options.includeHttpChannel: 是否把 channel=http 的 Provider 也登记（仅调试用），缺省 false。
 *
 * 返回:
 *   {
 *     servers,            交给 SDK 的 options.mcpServers
 *     allowedTools,       自动放行清单（mcp__server__tool 形态）
 *     deniedTools,        显式拒绝的宿主自带工具
 *     tools,              每个工具的接入映射
 *     providers,          按 Provider 的聚合视图（诊断用）
 *     mergedProviderIds,  被合并进同一个接入端点的 Provider
 *     skills, cli, debug, 其余通道的接入说明
 *     warnings            不阻断但应当被看见的情况
 *   }
 */
export function buildMountPlan(profile, options) {
  const settings = options === null || options === undefined ? {} : options
  const tools = Array.isArray(profile === null ? undefined : profile.tools) ? profile.tools : []
  const providers = Array.isArray(profile === null ? undefined : profile.providers)
    ? profile.providers
    : []

  /** 端点指纹 → { signature, config, providerKeys:Set, toolNames:[], serverName } */
  const groups = new Map()
  const toolEntries = []
  const skills = []
  const cli = []
  const debug = []
  const warnings = []

  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (name === '') {
      warnings.push('Profile 里有一个工具没有 name，已跳过：它在宿主侧无法被调用。')
      continue
    }
    const channel = typeof tool.channel === 'string' && tool.channel.trim() !== ''
      ? tool.channel.trim()
      : 'mcp'
    if (!KNOWN_CHANNELS.includes(channel)) {
      warnings.push('工具 ' + name + ' 的 channel 取值 ' + channel + ' 本运行时不认识，已跳过接入。')
      continue
    }

    if (channel === 'skill') {
      const config = tool.channel_config !== null && typeof tool.channel_config === 'object'
        ? tool.channel_config
        : {}
      const skillName = typeof config.name === 'string' ? config.name.trim() : ''
      const skillPath = typeof config.path === 'string' ? config.path.trim() : ''
      if (skillName === '' && skillPath === '') {
        throw new MountConfigError(
          '工具 ' + name + ' 的 channel 为 skill，但 channel_config.name 与 path 都没有：' +
            '宿主既不知道挂哪一份 Skill，也不知道去哪读，等于这条能力不存在。',
          { tool: name }
        )
      }
      skills.push({
        toolName: name,
        providerKey: resolveProviderKey(tool, providers),
        name: skillName,
        path: skillPath === '' ? null : resolveChannelPath(skillPath, config.root_hint),
        description: typeof tool.description === 'string' ? tool.description : ''
      })
      continue
    }

    if (channel === 'cli') {
      const config = tool.channel_config !== null && typeof tool.channel_config === 'object'
        ? tool.channel_config
        : {}
      const command = typeof config.command === 'string' ? config.command.trim() : ''
      if (command === '') {
        throw new MountConfigError(
          '工具 ' + name + ' 的 channel 为 cli，但 channel_config.command 为空：' +
            '没有命令就无法以命令行方式接入。',
          { tool: name }
        )
      }
      cli.push({
        toolName: name,
        providerKey: resolveProviderKey(tool, providers),
        command,
        argsTemplate: typeof config.args_template === 'string' ? config.args_template : null,
        stdinTemplate: typeof config.stdin_template === 'string' ? config.stdin_template : null,
        description: typeof tool.description === 'string' ? tool.description : ''
      })
      continue
    }

    if (channel === 'http') {
      // http 通道就是「只能经 CEP 代理读取」的旧形态。需求一明确它保留为本地
      // fixtures 的调试通道，不再是主链路，因此这里只登记不挂载：把它塞进
      // mcpServers 会得到一个连不上的条目，反而让启动变慢。
      debug.push({
        toolName: name,
        providerKey: resolveProviderKey(tool, providers),
        note: '调试通道：仅经 CEP 代理读取，需显式开启 includeHttpChannel 才会尝试接入。'
      })
      if (settings.includeHttpChannel === true) {
        warnings.push(
          '工具 ' + name + ' 走 http 调试通道，本次按调试模式登记但未自动挂载：' +
            '该通道是本地 fixtures 的取数口，不是能力供给的主链路。'
        )
      }
      continue
    }

    const providerKey = resolveProviderKey(tool, providers)
    const config = tool.channel_config !== null && typeof tool.channel_config === 'object'
      ? tool.channel_config
      : {}
    const signature = endpointSignature(config)
    const existing = groups.get(signature)
    if (existing === undefined) {
      groups.set(signature, {
        signature,
        config,
        providerKeys: new Set([providerKey]),
        toolNames: [name]
      })
    } else {
      existing.providerKeys.add(providerKey)
      existing.toolNames.push(name)
    }
  }

  // 条目命名：组内字典序最小的 provider 名做主名，其余记入 mergedProviderIds。
  // 用字典序而不是出现顺序，是为了「同一份 Profile 两次构建结果一致」。
  //
  // 撞名必须消解，不能靠 Map 覆盖：清洗（sanitizeServerName）会把不同的
  // provider 名映射到同一个键（例如 a b 与 a_b 都变成 a_b）。若直接写进
  // servers 对象，后者覆盖前者，而 allowedTools 仍列出两套工具名——
  // 结果是一个组名的工具被路由到另一个组的进程，取到错数据源且毫无报错。
  // 这比直接失败难查得多，所以这里按接入端点指纹追加后缀，并在 providersView
  // 里如实记录后缀，让「谁被改名了」可追溯。
  const groupsInOrder = []
  const takenNames = new Set()
  for (const group of groups.values()) {
    const names = Array.from(group.providerKeys).sort()
    const baseName = sanitizeServerName(names[0])
    let finalName = baseName
    if (takenNames.has(finalName)) {
      // 不同端点、同一清洗结果：加接入端点指纹后缀。
      // 指纹取自已排序的接入描述，因此同一份 Profile 无论遍历顺序如何，
      // 得到的后缀都相同——确定性不能因为一次撞名而丢掉。
      finalName = baseName + '__' + shortFingerprint(group.config)
      let counter = 2
      while (takenNames.has(finalName)) {
        finalName = baseName + '__' + shortFingerprint(group.config) + '_' + String(counter)
        counter += 1
      }
    }
    takenNames.add(finalName)
    group.serverName = finalName
    group.nameSuffixed = finalName !== baseName
    group.mergedProviderIds = names
    groupsInOrder.push(group)
  }
  groupsInOrder.sort((left, right) => (left.serverName < right.serverName ? -1 : left.serverName > right.serverName ? 1 : 0))

  const servers = {}
  const providersView = []
  const mergedProviderIds = []
  const allowedTools = []
  const serverNameOf = new Map()

  for (const group of groupsInOrder) {
    const serverConfig = toServerConfig(group.config, { providerEnv: settings.providerEnv })
    servers[group.serverName] = serverConfig
    for (const toolName of group.toolNames.slice().sort()) {
      serverNameOf.set(toolName, group.serverName)
      allowedTools.push('mcp__' + group.serverName + '__' + toolName)
    }
    for (const providerKey of group.mergedProviderIds) {
      providersView.push({
        providerKey,
        serverName: group.serverName,
        channel: 'mcp',
        transport: serverConfig.type,
        toolNames: group.toolNames.slice().sort()
      })
    }
    if (group.mergedProviderIds.length > 1) {
      mergedProviderIds.push({
        serverName: group.serverName,
        providerIds: group.mergedProviderIds.slice()
      })
    }
  }
  providersView.sort((left, right) =>
    left.providerKey < right.providerKey ? -1 : left.providerKey > right.providerKey ? 1 : 0
  )

  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (name === '') continue
    const channel = typeof tool.channel === 'string' && tool.channel.trim() !== ''
      ? tool.channel.trim()
      : 'mcp'
    if (channel === 'cli') {
      // Claude Agent SDK 的工具白名单只认 mcp__<server>__<tool> 形态，
      // 命令行通道的工具无法进白名单，因此对模型不可见。
      // 这件事必须说出来：静默跳过会让模型以为这个能力不存在，
      // 而配置里明明写了——两边不一致时，人只会去怀疑模型。
      warnings.push(
        '工具 ' + name + ' 的 channel 为 cli：Claude Agent SDK 的工具白名单只接受 MCP 形态，' +
          '该工具在本 Runtime 里不会被模型看到。若需要它可用，请把该 Provider 改为 mcp 通道，' +
          '或改用 DSH Runtime（它实现了 cli 通道的执行）。'
      )
      continue
    }
    if (channel !== 'mcp') continue
    const serverName = serverNameOf.get(name)
    if (serverName === undefined) continue
    toolEntries.push({
      name,
      channel,
      serverName,
      allowedName: 'mcp__' + serverName + '__' + name,
      description: typeof tool.description === 'string' ? tool.description : ''
    })
  }
  toolEntries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  allowedTools.sort()

  // 补一遍 Provider 维度的非 mcp 通道。
  //
  // 为什么必须补：Skill 通道的来源通常不暴露为工具（例如记忆源 openviking），
  // 它只出现在 Profile.providers[] 上。上面的循环只遍历 tools[]，
  // 因此这类 Provider 的 channel=skill 从未被处理——路径不解析、SKILL.md
  // 是否存在不校验、也不产生任何告警。用户把路径写错时不会有人知道。
  // 而 Skill 通道的正文恰恰要注入稳定段，漏掉它等于漏掉一段本该在上下文里的行为指引。
  const seenSkillKeys = new Set(skills.map((item) => item.providerKey + '|' + item.name + '|' + item.path))
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    const providerKey = typeof provider.provider_id === 'string' ? provider.provider_id.trim() : ''
    if (providerKey === '') continue
    const channel = typeof provider.channel === 'string' && provider.channel.trim() !== ''
      ? provider.channel.trim()
      : 'http'
    if (channel !== 'skill') continue

    const config = provider.channel_config !== null && typeof provider.channel_config === 'object'
      ? provider.channel_config
      : {}
    const skillName = typeof config.name === 'string' ? config.name.trim() : ''
    const skillPathRaw = typeof config.path === 'string' ? config.path.trim() : ''
    if (skillName === '' && skillPathRaw === '') {
      throw new MountConfigError(
        'Provider ' + providerKey + ' 的 channel 为 skill，但 channel_config.name 与 path 都没有：' +
          '宿主既不知道挂哪一份 Skill，也不知道去哪读，等于这条能力不存在。',
        { providerKey }
      )
    }

    // 路径必须在这里解析并校验存在性：这是唯一能发现「配了但文件不在」的时刻。
    let resolvedPath = ''
    if (skillPathRaw !== '') {
      resolvedPath = resolveChannelPath(skillPathRaw, {
        rootHint: typeof config.root_hint === 'string' ? config.root_hint : undefined,
        roots: settings.roots
      })
      if (!existsSync(resolvedPath)) {
        warnings.push(
          'Provider ' + providerKey + ' 声明的 Skill 文件不存在：' + resolvedPath +
            '。该 Provider 的行为指引不会被注入，模型将缺少这部分纪律。'
        )
      }
    }

    const dedupeKey = providerKey + '|' + skillName + '|' + resolvedPath
    if (seenSkillKeys.has(dedupeKey)) continue
    seenSkillKeys.add(dedupeKey)
    skills.push({
      toolName: '',
      providerKey,
      name: skillName,
      path: resolvedPath,
      declaredPath: skillPathRaw,
      channel: 'skill',
      purposes: Array.isArray(provider.purposes) ? provider.purposes.slice() : []
    })
  }
  skills.sort((left, right) => (left.providerKey < right.providerKey ? -1 : left.providerKey > right.providerKey ? 1 : 0))

  return {
    servers,
    allowedTools,
    deniedTools: DEFAULT_DENIED_TOOLS.slice(),
    tools: toolEntries,
    providers: providersView,
    mergedProviderIds,
    skills,
    cli,
    debug,
    warnings
  }
}

/**
 * 检查接入计划里引用的本地资产是否真的存在。
 *
 * 单独一个函数而不是塞进 buildMountPlan：接入计划要保持纯函数（不碰文件系统），
 * 否则同一份 Profile 在不同机器上会得到不同结果，「确定性」这条断言就没法写。
 * @param {object} plan 接入计划。
 * @returns {{missing: Array<{kind: string, path: string, toolName: string}>}} 缺失清单。
 */
export function findMissingAssets(plan) {
  const missing = []
  if (plan === null || plan === undefined) return { missing }
  for (const skill of Array.isArray(plan.skills) ? plan.skills : []) {
    if (skill.path === null) continue
    if (!existsSync(skill.path)) {
      missing.push({ kind: 'skill', path: skill.path, toolName: skill.toolName })
    }
  }
  for (const serverName of Object.keys(plan.servers === undefined ? {} : plan.servers)) {
    const config = plan.servers[serverName]
    if (config.type !== 'stdio') continue
    for (const arg of Array.isArray(config.args) ? config.args : []) {
      // 只检查看起来像脚本路径的参数：裸字面量（子命令名、开关）不是文件。
      if (!arg.includes('/') && !arg.endsWith('.js') && !arg.endsWith('.mjs')) continue
      if (!existsSync(arg)) {
        missing.push({ kind: 'mcp-script', path: arg, toolName: serverName })
      }
    }
  }
  return { missing }
}

/**
 * 生成 SDK 的权限相关选项。
 *
 * 四层防御的落点见文件头。这里把「可用工具集」交给 tools（空数组 = 全部禁用），
 * 把「自动放行」交给 allowedTools，把「显式排除」交给 disallowedTools，最后用
 * canUseTool 兜住任何漏网的工具名。
 *
 * 参数:
 *   plan: 接入计划。
 *   options.permissionMode: 权限模式，缺省 dontAsk（不弹提示，未放行即拒绝）。
 *     为什么不是 default：default 会尝试向人类要确认，而本运行时常常跑在无人值守的
 *     批处理里，弹确认等于挂住；dontAsk 的语义正是「不问，未预授权就拒绝」。
 *
 * 返回:
 *   { tools, allowedTools, disallowedTools, permissionMode, canUseTool, decisions }
 */
export function buildPermissionOptions(plan, options) {
  const settings = options === null || options === undefined ? {} : options
  const allowed = Array.isArray(plan === null ? undefined : plan.allowedTools)
    ? plan.allowedTools.slice()
    : []
  const allowedSet = new Set(allowed)
  const denied = Array.isArray(plan === null ? undefined : plan.deniedTools)
    ? plan.deniedTools.slice()
    : DEFAULT_DENIED_TOOLS.slice()

  /** 被 canUseTool 拦下的调用，留给账本与诊断。 */
  const decisions = []

  const canUseTool = async (toolName, input) => {
    if (allowedSet.has(toolName)) {
      return { behavior: 'allow', updatedInput: input }
    }
    decisions.push({ tool: String(toolName), behavior: 'deny' })
    return {
      behavior: 'deny',
      message:
        '工具 ' + String(toolName) + ' 不在本场景的 Profile 工具清单里，已拒绝。' +
        '本运行时按只读分析场景配置，默认拒绝宿主自带的 Bash、Read、Write 等工具：' +
        '需要的数据只能经 Profile 声明的 MCP 工具取回。'
    }
  }

  return {
    // 空数组表示禁用全部宿主自带工具；MCP 工具由 mcpServers 提供，不受此项影响。
    tools: [],
    allowedTools: allowed,
    disallowedTools: denied,
    permissionMode: typeof settings.permissionMode === 'string' && settings.permissionMode !== ''
      ? settings.permissionMode
      : 'dontAsk',
    canUseTool,
    decisions
  }
}
