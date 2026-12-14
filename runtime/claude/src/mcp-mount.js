/**
 * 接入计划（mcp-mount）：把 SDK 的 MountPlan 翻译成宿主原生接入方式。
 *
 * 接入计划的编译（聚合、命名、参数锚定、环境最小集、Skill 路径解析、提示词拼装）
 * 全部由 SDK 承担。这里只剩三件与宿主强相关的事：
 *   1. 形状翻译：SDK 用 transport，Claude SDK 的 options.mcpServers 用 type；本仓库
 *      既有使用方还依赖 tools/providers/skills/cli/debug 这些诊断视图，它们由 SDK 的
 *      产物反推，不重新做一遍聚合决策；
 *   2. 读盘：Skill 正文与「文件是否存在」是 IO，SDK 的编译函数是纯函数，读盘归宿主；
 *   3. 权限：四层防御是 Claude 宿主的落点，其中回调那层还要按 DECISIONS D2 剔除声明性键。
 *
 * 【白名单是安全边界，不是便利选项】
 * Claude Code 自带 Bash、Read、Write，足以读写本机任意文件、执行任意命令。一个只读
 * 业务分析运行时拿到这些工具，等于变成一台有 shell 的机器。因此是「默认拒绝」：
 * tools 置空 + disallowedTools 显式排除 + allowedTools 只放行 Profile 声明的 MCP 工具 +
 * canUseTool 兜住漏网的工具名。四层里任一层失效，剩下的仍能兜住。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { existsSync } from 'node:fs'

import { ROOT_HINTS } from './paths.js'
import {
  DEFAULT_DENIED_TOOLS,
  MountConfigError,
  RECOGNIZED_CHANNELS,
  buildAllowlist,
  buildMountPlan as buildSdkMountPlan,
  endpointSignature,
  isToolAllowed,
  loadSkillBodies,
  normalizeMcpServer,
  sanitizeServerName,
  stripDeclarativeKeys,
  mergeToolArguments,
  toolArgumentView
} from './sdk.js'

export { DEFAULT_DENIED_TOOLS, MountConfigError, endpointSignature, sanitizeServerName }

/** 本运行时认识的接入通道（取值由 SDK 契约给定，这里只是别名）。 */
export const KNOWN_CHANNELS = RECOGNIZED_CHANNELS

/** Skill 段的标题前缀：注入 systemPrompt 时每份 Skill 一段。 */
const SKILL_SECTION_PREFIX = '## 技能：'

/** 收敛成「只含非空字符串」的对象（环境变量与 http 参数都用这个口径）。 */
function pickStrings(source) {
  const result = {}
  if (source === null || source === undefined || typeof source !== 'object') return result
  for (const key of Object.keys(source)) {
    if (typeof source[key] === 'string' && source[key] !== '') result[key] = source[key]
  }
  return result
}

/**
 * 宿主决定下发给 Provider 子进程的环境变量。
 *
 * 只给 PATH 与 HOME：只读数据源需要的是「找得到解释器」与「有家目录」，宿主凭据
 * （ANTHROPIC_*、云厂商 token）一律不下发——给了就等于把数据源接进计费账户体系。
 */
function providerEnvironment(extra) {
  return Object.assign(
    {
      PATH: typeof process.env.PATH === 'string' ? process.env.PATH : '',
      HOME: typeof process.env.HOME === 'string' ? process.env.HOME : ''
    },
    pickStrings(extra)
  )
}

/** 把 SDK 的 ServerEntry 收敛成宿主形态：transport 改名 type，http 只留 url。 */
function toHostServer(entry) {
  const source = entry === null || entry === undefined ? {} : entry
  if (source.transport === 'http') {
    const result = { type: 'http', url: source.url }
    const headers = pickStrings(source.headers)
    if (Object.keys(headers).length > 0) result.headers = headers
    return result
  }
  return {
    type: 'stdio',
    command: source.command,
    args: Array.isArray(source.args) ? source.args.slice() : [],
    env: pickStrings(source.env)
  }
}

/**
 * 把 Profile 给出的接入描述翻译成宿主形态的 MCP server 描述。
 *
 * 校验（缺 transport / 未知 transport / 缺 url / 缺 command）、root_hint 锚定、裸名
 * node 替换、环境最小集全在 SDK 的 normalizeMcpServer 里，本函数只补一次改名。
 * @param {object} config Profile 里该工具的接入描述对象。
 * @param {object} options {providerEnv, pathRoots, nodeExecutable, toolName}。
 * @returns {object} { type:'stdio', command, args, env } 或 { type:'http', url }。
 */
export function toServerConfig(config, options) {
  const settings = options === null || options === undefined ? {} : options
  return toHostServer(
    normalizeMcpServer(config, {
      toolName: typeof settings.toolName === 'string' ? settings.toolName : 'channel',
      pathRoots: settings.pathRoots === undefined ? ROOT_HINTS : settings.pathRoots,
      nodeExecutable:
        typeof settings.nodeExecutable === 'string' ? settings.nodeExecutable : process.execPath,
      providerEnv: providerEnvironment(settings.providerEnv)
    })
  )
}

/**
 * 从已锚定的绝对路径反推 Profile 里声明的相对路径（诊断用）。
 *
 * 声明路径属于 Profile 的通道细节、解释权在 SDK；宿主手里只有锚定后的绝对路径，而它
 * 恰好由某个根拼出来，去掉根前缀即可拿回声明值。
 */
function declaredPathOf(resolved, pathRoots) {
  if (typeof resolved !== 'string') return resolved
  const roots = Object.keys(pathRoots)
    .map((key) => pathRoots[key])
    .filter((root) => typeof root === 'string' && root !== '')
    .sort((left, right) => right.length - left.length)
  for (const root of roots) {
    if (resolved.startsWith(root + '/')) return resolved.slice(root.length + 1)
  }
  return resolved
}

/**
 * 构建接入计划。
 *
 * 参数: profile、options.providerEnv / pathRoots / nodeExecutable / includeSectionSource。
 * 返回: { servers, allowedTools, deniedTools, tools, providers, mergedProviderIds,
 *         skills, cli, debug, debugEndpoint, toolArguments, channels,
 *         systemPrompt, stableSections, warnings }
 */
export function buildMountPlan(profile, options) {
  const settings = options === null || options === undefined ? {} : options
  const pathRoots = settings.pathRoots === undefined ? ROOT_HINTS : settings.pathRoots
  const sdkPlan = buildSdkMountPlan(profile, {
    pathRoots,
    nodeExecutable:
      typeof settings.nodeExecutable === 'string' ? settings.nodeExecutable : process.execPath,
    providerEnv: providerEnvironment(settings.providerEnv),
    // Claude Agent SDK 的工具白名单只认 MCP 形态：传 false 让 SDK 产出「该能力在本宿主
    // 看不到」的告警，而不是静默跳过（配置里写了却看不见时，人只会去怀疑模型）。
    hostSupportsCli: false,
    includeSectionSource: settings.includeSectionSource === true
  })

  const servers = {}
  for (const name of Object.keys(sdkPlan.mcpServers)) servers[name] = toHostServer(sdkPlan.mcpServers[name])

  // 工具名到 server 的反查：allowedTools 就是 SDK 的聚合结论，本模块不重算聚合。
  const serverOfTool = new Map()
  for (const serverName of Object.keys(servers)) {
    const prefix = 'mcp__' + serverName + '__'
    for (const allowedName of sdkPlan.allowedTools) {
      if (allowedName.startsWith(prefix)) serverOfTool.set(allowedName.slice(prefix.length), serverName)
    }
  }

  const profileTools = Array.isArray(profile === null ? undefined : profile.tools) ? profile.tools : []
  const toolEntries = []
  const debug = []
  const channels = []
  const providerKeysByServer = new Map()

  for (const tool of profileTools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (name === '') continue
    const channel = typeof tool.channel === 'string' && tool.channel.trim() !== ''
      ? tool.channel.trim()
      : 'mcp'
    if (channels.includes(channel) === false) channels.push(channel)
    const description = typeof tool.description === 'string' ? tool.description : ''
    const declaredProvider = typeof tool.provider_id === 'string' ? tool.provider_id.trim() : ''

    if (channel === 'http') {
      // 旧形态：只能经 CEP 代理取数。登记为调试通道，不进白名单、不拉起进程。
      debug.push({ toolName: name, providerKey: declaredProvider, note: '调试通道：仅经 CEP 代理读取，不是主链路。' })
      continue
    }
    const serverName = serverOfTool.get(name)
    if (serverName === undefined) continue
    toolEntries.push({
      name,
      channel,
      serverName,
      allowedName: 'mcp__' + serverName + '__' + name,
      description
    })
    if (providerKeysByServer.has(serverName) === false) providerKeysByServer.set(serverName, new Set())
    providerKeysByServer.get(serverName).add(declaredProvider === '' ? serverName : declaredProvider)
  }
  toolEntries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

  // Provider 视图与合并留痕：从「工具 → server」反推。这份数据不参与接入决策，只用于
  // 诊断与账本；合并必须被显式记录，否则事后无法解释「三个 Provider 只起了一个进程」。
  const providers = []
  const mergedProviderIds = []
  for (const [serverName, keys] of providerKeysByServer) {
    const providerIds = Array.from(keys).sort()
    const toolNames = toolEntries.filter((item) => item.serverName === serverName).map((item) => item.name)
    for (const providerKey of providerIds) {
      providers.push({ providerKey, serverName, channel: 'mcp', transport: servers[serverName].type, toolNames: toolNames.slice() })
    }
    if (providerIds.length > 1) mergedProviderIds.push({ serverName, providerIds })
  }
  providers.sort((left, right) => (left.providerKey < right.providerKey ? -1 : left.providerKey > right.providerKey ? 1 : 0))

  const cli = []
  for (const item of sdkPlan.cliTools) {
    const declared = profileTools.find((tool) => tool !== null && typeof tool === 'object' && tool.name === item.name)
    cli.push({
      toolName: item.name,
      providerKey: item.providerKey,
      command: item.command,
      argsTemplate: typeof item.argsTemplate === 'string' && item.argsTemplate !== '' ? item.argsTemplate : null,
      stdinTemplate: null,
      description: declared !== undefined && typeof declared.description === 'string' ? declared.description : ''
    })
  }

  // ---- Skill 正文（DECISIONS D1）----
  // 只对「文件确实存在」的 Skill 调 SDK 的装载器：不存在的那些由宿主给出与改造前一致的
  // 告警文案，避免同一份缺失被报两遍。
  const skills = []
  for (const skill of sdkPlan.skills) {
    const rawPath = typeof skill.path === 'string' ? skill.path : ''
    const path = rawPath.endsWith('/') ? rawPath.replace(/\/+$/, '') : rawPath
    skills.push({
      toolName: '',
      providerKey: skill.providerKey,
      name: skill.name,
      path,
      declaredPath: declaredPathOf(path, pathRoots),
      body: '',
      missing: false
    })
  }
  const readable = skills.filter((skill) => skill.path !== '' && skill.path.endsWith('/') === false && existsSync(skill.path))
  const bodiesByKey = new Map()
  for (const body of loadSkillBodies({ skills: readable }).bodies) {
    bodiesByKey.set(body.providerKey + '|' + body.name + '|' + body.path, body)
  }

  const warnings = sdkPlan.warnings.slice()
  for (const skill of skills) {
    const loaded = bodiesByKey.get(skill.providerKey + '|' + skill.name + '|' + skill.path)
    if (loaded !== undefined) {
      skill.body = loaded.content
      skill.missing = loaded.missing
      continue
    }
    skill.missing = true
    warnings.push(
      'Provider ' + skill.providerKey + ' 声明的 Skill 文件不存在：' + skill.path +
        '。该 Provider 的行为指引不会被注入，模型将缺少这部分纪律。'
    )
  }

  // Skill 段拼在稳定段与工具段之后：正文是「怎么做事」的纪律，放在「有哪些工具」之后
  // 读起来才连贯。空正文不留标题——空标题会让模型以为内容本来该有却丢了。
  const skillSections = []
  for (const skill of skills) {
    if (skill.body === '') continue
    skillSections.push(SKILL_SECTION_PREFIX + (skill.name !== '' ? skill.name : skill.providerKey) + '\n' + skill.body)
  }
  const systemPrompt = skillSections.length === 0
    ? sdkPlan.systemPrompt
    : sdkPlan.systemPrompt + '\n\n' + skillSections.join('\n\n')

  return {
    profileName: sdkPlan.profileName,
    specVersion: sdkPlan.specVersion,
    specHash: sdkPlan.specHash,
    systemPrompt,
    stableSections: sdkPlan.stableSections,
    servers,
    allowedTools: sdkPlan.allowedTools,
    deniedTools: sdkPlan.deniedTools,
    tools: toolEntries,
    providers,
    mergedProviderIds,
    skills,
    cli,
    debug,
    debugEndpoint: sdkPlan.debugEndpoint,
    toolArguments: sdkPlan.toolArguments,
    channels,
    warnings
  }
}

/**
 * 检查计划里引用的本地资产是否真的存在。
 *
 * 单独一个函数：计划要保持可复现（同一份 Profile 在任何机器上得到同一份计划），
 * 文件存在性是本机事实，不能混进计划本体。
 * @returns {{missing: Array<{kind: string, path: string, toolName: string}>}}
 */
export function findMissingAssets(plan) {
  const missing = []
  if (plan === null || plan === undefined) return { missing }
  for (const skill of Array.isArray(plan.skills) ? plan.skills : []) {
    if (typeof skill.path !== 'string' || skill.path === '') continue
    if (!existsSync(skill.path)) missing.push({ kind: 'skill', path: skill.path, toolName: skill.toolName })
  }
  for (const [serverName, config] of Object.entries(plan.servers === undefined ? {} : plan.servers)) {
    if (config.type !== 'stdio') continue
    for (const arg of Array.isArray(config.args) ? config.args : []) {
      // 只检查看起来像脚本路径的参数：裸字面量（子命令名、开关）不是文件。
      if (!arg.includes('/') && !arg.endsWith('.js') && !arg.endsWith('.mjs')) continue
      if (!existsSync(arg)) missing.push({ kind: 'mcp-script', path: arg, toolName: serverName })
    }
  }
  return { missing }
}

/**
 * 生成宿主的权限选项（四层防御的落点见文件头）。
 *
 * 参数:
 *   plan: 接入计划。
 *   options.permissionMode: 权限模式，缺省 dontAsk（不问，未预授权即拒绝）。不用 default：
 *     default 会向人类要确认，而本运行时常常跑在无人值守的批处理里，弹确认等于挂住。
 * 返回: { tools, allowedTools, disallowedTools, permissionMode, canUseTool, decisions }
 */
export function buildPermissionOptions(plan, options) {
  const settings = options === null || options === undefined ? {} : options
  // 白名单由 SDK 从计划里取（只留 mcp__server__tool 形态并去重排序），宿主不自带规则，
  // 避免两处口径分叉。
  const allowed = buildAllowlist(plan)
  const denied = Array.isArray(plan === null ? undefined : plan.deniedTools)
    ? plan.deniedTools.slice()
    : DEFAULT_DENIED_TOOLS.slice()

  /** 被拦下或剔除过参数的调用，留给账本与诊断。 */
  const decisions = []

  const canUseTool = async (toolName, input) => {
    // 闸门交给 SDK：全名与裸名都认，拒绝理由可操作（默认拒绝 + 该找 CEP 改 Profile）。
    // 宿主不再自己拼拒绝文案——文案里写错责任方，比没有文案更贵。
    const verdict = isToolAllowed(plan, toolName)
    if (verdict.allowed === false) {
      decisions.push({ tool: String(toolName), behavior: 'deny' })
      return { behavior: 'deny', message: verdict.reason }
    }
    // DECISIONS D2 的兜底：这个回调里拿不到 MCP 工具的 inputSchema（schema 在握手之后
    // 由传输层持有），因此按已知的声明性键名剔除。这些键是给模型的约束、不是服务端入参，
    // 而 inputSchema 是 additionalProperties:false，原样发过去每次调用都会被判非法。
    const filtered = stripDeclarativeKeys(input)

    // 场景级默认参数必须补上。Profile 把 domain（本体域）这类必填项固化在
    // rendering.tool_arguments 里，服务端 schema 是 required，模型不传就必然失败。
    // 此前这里只做过滤、不补默认参数，导致同一份 Profile 在 DSH 上能调 query_ontology、
    // 在 Claude 上不能——这是两个宿主的行为分叉，不是风格差异。
    const ctx = { task: typeof settings.getTask === 'function' ? settings.getTask() : '', warnings: [] }
    const merged = mergeToolArguments(toolArgumentView(plan, toolName), filtered.args, ctx)

    // {task} 占位符要替换成本轮任务文本。本轮还没有任务文本时（例如挂载期预热），
    // 保留 {task} 字面量等于把占位符当参数发出去，服务端只会回「参数不合法」。
    // 宁可丢掉这个键、让模型自己给值，也不要发一个明显不对的值。
    const unusable = []
    for (const key of Object.keys(merged)) {
      if (typeof merged[key] === 'string' && merged[key].includes('{task}')) unusable.push(key)
    }
    for (const key of unusable) delete merged[key]
    if (unusable.length > 0) {
      // 本模块没有 logger，留痕走 decisions：宿主读它决定要不要告警，
      // 账本也能看到「这一轮有默认参数被丢弃」，不会静默。
      decisions.push({
        tool: String(toolName),
        behavior: 'allow',
        unresolvedTaskKeys: unusable.slice().sort(),
        note: '默认参数里有 {task} 占位符但本轮没有任务文本可供替换：已丢弃这些默认值，由模型自行给值。'
      })
    }

    const dropped = filtered.dropped.slice()
    const addedDefaults = []
    for (const key of Object.keys(merged)) {
      if (Object.hasOwn(filtered.args, key) === false) addedDefaults.push(key)
    }
    if (dropped.length > 0 || addedDefaults.length > 0) {
      decisions.push({
        tool: String(toolName),
        behavior: 'allow',
        dropped,
        addedDefaults: addedDefaults.sort()
      })
    }
    return { behavior: 'allow', updatedInput: merged }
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
