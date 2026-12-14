/**
 * 接入计划编译（mount-planner）：把 CEP 下发的 Profile 翻译成宿主无关的 MountPlan。
 *
 * 【这是整条链路的核心】
 * 它把「怎么接」（transport、命令、环境变量、端点）与「去哪取数」（Provider 的
 * 工具与口径）彻底分开：本函数不发起任何取数请求、不持有任何 Provider 凭据，
 * 只产出接入方式。中间表示让核心稳定、适配器可替换。
 *
 * 【纯函数是硬约束】
 * 不读盘、不联网、不读机器时钟、不读 process.env、不取 process.execPath。
 * 所有环境事实（根目录、Node 可执行文件、Provider 环境变量、宿主能力）由 options
 * 显式传入。只要有一处环境依赖，两种语言就永远算不出同一份 expect，契约用例直接失效。
 *
 * 【两条来自裁决的口径，优先级高于任何现有实现】
 *   D3 子进程环境只下发最小集：channel_config.env 的字符串值加 options.providerEnv，
 *      不继承宿主 process.env。把宿主凭据交给第三方 MCP 服务端是泄露，不是设计差异。
 *   D4 参数只锚定「像路径的」值：--port 与 8010 不能被拼成 /repo/--port。
 *
 * 【D5 端点指纹必须包含 root_hint】
 * 同一段相对路径在两个根下是两份不同的脚本。把 root_hint 排除在指纹外，这两个端点
 * 会被判成同一个而合并成一个进程，工具被静默路由到错的脚本——宁可多起一个进程，
 * 也不静默合并。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { MountConfigError, isPlainObject } from './errors.js'
import { fingerprint8, sha256Hex } from './canonical.js'
import { buildPrompt, normalizeStableSections } from './prompt-builder.js'
import { hasAnyKey, mergeDefaultLayers } from './arguments.js'
import { anchorDeclaredPath, anchorPath, looksLikePath } from './paths.js'

/** 宿主自带、缺省必须显式拒绝的工具名（纵深防御的一层）。 */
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

/** 本运行时认识的通道取值。 */
export const RECOGNIZED_CHANNELS = Object.freeze(['mcp', 'skill', 'cli', 'http'])

/** 通道缺失时的回落值：向后兼容旧 Profile。 */
export const DEFAULT_CHANNEL = 'mcp'

/** 裸名 node 的候选写法。 */
const NODE_COMMAND_NAMES = Object.freeze(['node', 'nodejs'])

/**
 * 清洗 server 名，使其可作为 MCP 工具名的中间段。
 *
 * 规则：去首尾空白；非 [A-Za-z0-9_-] 的字符每段替换成一个下划线；去首尾下划线；
 * 结果为空时回落 mcp_ 加原名摘要前 8 位（保证同名输入得到同名输出）。
 * @param {unknown} name 原始 server 名。
 * @returns {string} 清洗后的名字。
 */
export function sanitizeServerName(name) {
  const text = typeof name === 'string' ? name.trim() : ''
  const replaced = text.replace(/[^A-Za-z0-9_-]+/g, '_')
  const trimmed = replaced.replace(/^_+/, '').replace(/_+$/, '')
  if (trimmed !== '') return trimmed
  return 'mcp_' + sha256Hex(text).slice(0, 8)
}

/**
 * 生成接入端点签名：契约固定为 { transport, command, args, url, env, root_hint }。
 *
 * 取值一律来自 Profile 里声明的原始值（不做根目录锚定、不换 Node 可执行文件）：
 * 签名要回答的是「Profile 声明的是不是同一份接入方式」，而不是「本机上解析成什么」。
 * args 只保留字符串项，env 只保留字符串值，缺省分别按空数组与空对象。
 * @param {unknown} channelConfig channel_config 对象。
 * @returns {object} 端点签名对象。
 */
export function endpointSignature(channelConfig) {
  const config = isPlainObject(channelConfig) ? channelConfig : {}
  const args = Array.isArray(config.args) ? config.args.filter((item) => typeof item === 'string') : []
  const env = {}
  const rawEnv = isPlainObject(config.env) ? config.env : {}
  for (const key of Object.keys(rawEnv)) {
    if (typeof rawEnv[key] === 'string') env[key] = rawEnv[key]
  }
  return {
    transport: typeof config.transport === 'string' ? config.transport.trim() : '',
    command: typeof config.command === 'string' ? config.command.trim() : '',
    args,
    url: typeof config.url === 'string' ? config.url.trim() : '',
    env,
    root_hint: typeof config.root_hint === 'string' ? config.root_hint.trim() : ''
  }
}

/**
 * 解析 root_hint 到锚点根目录。
 *
 * 三种情形：没有声明 root_hint 时返回 null（没有锚点，不锚定）；
 * pathRoots 未提供时返回 null（核心不猜宿主环境，解析是适配器的职责）；
 * pathRoots 提供了但缺这个口令时抛错——猜一个根会读到另一个碰巧存在的同名文件。
 * @param {unknown} rootHint 配置里的 root_hint。
 * @param {unknown} pathRoots 口令到绝对目录的映射。
 * @param {string} toolName 出错时点名用。
 * @returns {string|null} 绝对目录或 null。
 */
export function resolveRootHint(rootHint, pathRoots, toolName) {
  const key = typeof rootHint === 'string' ? rootHint.trim() : ''
  if (key === '') return null
  if (isPlainObject(pathRoots) === false) return null
  if (Object.hasOwn(pathRoots, key) && typeof pathRoots[key] === 'string' && pathRoots[key].trim() !== '') {
    return pathRoots[key].trim()
  }
  throw new MountConfigError(
    '工具 ' + toolName + ' 的 channel_config.root_hint 取值 ' + JSON.stringify(key) +
      ' 在 options.pathRoots 里没有对应的根目录：' +
      '可用的口令是 ' + (Object.keys(pathRoots).length === 0 ? '（空）' : Object.keys(pathRoots).join('、')) + '。' +
      'root_hint 决定相对路径锚定在哪个根，猜一个根会读到另一个碰巧存在的同名文件。',
    { toolName, rootHint: key }
  )
}

/**
 * 合并子进程环境变量：只取字符串值，providerEnv 覆盖同名声明值，空串丢弃。
 *
 * 不自动注入 PATH 与 HOME，更不下发宿主 process.env：那是凭据泄露（D3）。
 * 宿主环境由适配器通过 providerEnv 显式决定，SDK 不替它猜。
 * @param {unknown} declaredEnv channel_config.env。
 * @param {unknown} providerEnv options.providerEnv。
 * @returns {object} 最终环境变量表。
 */
export function mergeProviderEnv(declaredEnv, providerEnv) {
  const merged = {}
  for (const layer of [declaredEnv, providerEnv]) {
    if (isPlainObject(layer) === false) continue
    for (const key of Object.keys(layer)) {
      const value = layer[key]
      if (typeof value !== 'string' || value === '') continue
      merged[key] = value
    }
  }
  return merged
}

/**
 * 把 MCP 工具的 channel_config 归一化成 ServerEntry，并校验合法取值。
 * @param {unknown} channelConfig channel_config 对象。
 * @param {object} settings {toolName, pathRoots, nodeExecutable, providerEnv}。
 * @returns {object} stdio 或 http 形态的 ServerEntry。
 */
export function normalizeMcpServer(channelConfig, settings) {
  const toolName = typeof settings.toolName === 'string' ? settings.toolName : ''
  if (isPlainObject(channelConfig) === false) {
    throw new MountConfigError(
      '工具 ' + toolName + ' 的 channel_config 必须是对象，当前是 ' +
        (channelConfig === null ? 'null' : typeof channelConfig) + '。' +
        'MCP 通道需要知道 transport 与接入地址，无法从别的形状推断。',
      { toolName }
    )
  }

  const transport = typeof channelConfig.transport === 'string' ? channelConfig.transport.trim() : ''
  if (transport === '') {
    throw new MountConfigError(
      '工具 ' + toolName + ' 的 MCP 通道缺少 channel_config.transport：' +
        '本运行时只支持 stdio 与 http 两种传输，猜一种会得到一个永远连不上的挂载。',
      { toolName }
    )
  }
  if (transport !== 'stdio' && transport !== 'http') {
    throw new MountConfigError(
      'MCP 通道只支持 stdio 与 http 两种传输，工具 ' + toolName + ' 声明的是 ' +
        JSON.stringify(transport) + '。传输方式认不出来就无法确定怎么与 Provider 建立连接。',
      { toolName, transport }
    )
  }

  if (transport === 'http') {
    const url = typeof channelConfig.url === 'string' ? channelConfig.url.trim() : ''
    if (url === '') {
      throw new MountConfigError(
        '工具 ' + toolName + ' 的 MCP http 传输需要 channel_config.url（MCP 端点地址），当前为空：' +
          '没有地址就无法建立连接，宁可拒绝也不产出一个连不上的条目。',
        { toolName }
      )
    }
    // http 的 headers 必须一起带出来。否则带鉴权的 MCP 端点会在计划层丢掉
    // Authorization 之类的请求头，连接被拒却看不出是计划丢了东西还是端点配错了。
    // 只收字符串值的键：非字符串（数字、对象、null）塞进请求头只会在发送时才炸，
    // 那时已经离配置很远，排查成本高。
    const rawHeaders = isPlainObject(channelConfig.headers) ? channelConfig.headers : null
    if (rawHeaders === null) return { transport: 'http', url }
    const headers = {}
    for (const key of Object.keys(rawHeaders).sort()) {
      const value = rawHeaders[key]
      if (typeof value === 'string') headers[key] = value
    }
    if (Object.keys(headers).length === 0) return { transport: 'http', url }
    return { transport: 'http', url, headers }
  }

  const command = typeof channelConfig.command === 'string' ? channelConfig.command.trim() : ''
  if (command === '') {
    throw new MountConfigError(
      '工具 ' + toolName + ' 的 MCP stdio 传输需要 channel_config.command（要启动的程序），当前为空：' +
        '没有可执行文件就拉不起 MCP 服务端。',
      { toolName }
    )
  }

  const root = resolveRootHint(channelConfig.root_hint, settings.pathRoots, toolName)
  const rawArgs = Array.isArray(channelConfig.args) ? channelConfig.args : []
  const args = []
  for (const item of rawArgs) {
    if (typeof item !== 'string' || item.trim() === '') continue
    args.push(anchorPath(item, root))
  }

  const nodeExecutable = typeof settings.nodeExecutable === 'string' ? settings.nodeExecutable.trim() : ''
  const commandText = NODE_COMMAND_NAMES.includes(command) && nodeExecutable !== ''
    ? nodeExecutable
    : command

  return {
    transport: 'stdio',
    command: anchorCommandPath(commandText, root, nodeExecutable),
    args,
    env: mergeProviderEnv(channelConfig.env, settings.providerEnv)
  }
}

/**
 * 锚定命令本身：裸命令名交给宿主解析，带路径的相对命令按根目录锚定。
 * @param {string} command 已解析 Node 可执行文件后的命令。
 * @param {string|null} root 锚点根目录。
 * @param {string} nodeExecutable 宿主提供的 Node 可执行文件。
 * @returns {string} 最终命令。
 */
export function anchorCommandPath(command, root, nodeExecutable) {
  if (NODE_COMMAND_NAMES.includes(command) && nodeExecutable !== '') return nodeExecutable
  if (looksLikePath(command) === false) return command
  return anchorPath(command, root)
}

/**
 * 解析工具的 providerKey（三级回退）。
 *
 * 1. tool.provider_id 非空；
 * 2. providers 里 channel 与端点签名都匹配的那一条（多条取字典序最小）；
 * 3. 都解析不到时造稳定名 endpoint_加端点指纹——不能放弃聚合，
 *    否则退回「一个工具一个进程」。
 * @param {object} tool 工具对象。
 * @param {string} channel 已归一化的通道。
 * @param {string} fingerprint 端点指纹。
 * @param {object[]} providers Profile.providers。
 * @returns {string} providerKey。
 */
export function resolveProviderKey(tool, channel, fingerprint, providers) {
  if (typeof tool.provider_id === 'string' && tool.provider_id.trim() !== '') {
    return tool.provider_id.trim()
  }
  const matched = []
  for (const provider of providers) {
    if (isPlainObject(provider) === false) continue
    const providerChannel = typeof provider.channel === 'string' && provider.channel.trim() !== ''
      ? provider.channel.trim()
      : DEFAULT_CHANNEL
    if (providerChannel !== channel) continue
    const signature = fingerprint8(endpointSignature(provider.channel_config))
    if (signature !== fingerprint) continue
    const id = typeof provider.provider_id === 'string' ? provider.provider_id.trim() : ''
    if (id !== '') matched.push(id)
  }
  matched.sort()
  return matched.length > 0 ? matched[0] : 'endpoint_' + fingerprint
}

/**
 * 编译接入计划。
 * @param {unknown} profile CEP 下发的 Profile。
 * @param {unknown} [options] 环境事实与行为开关。
 * @returns {object} MountPlan（13 个字段）。
 */
export function buildMountPlan(profile, options) {
  if (isPlainObject(profile) === false) {
    throw new TypeError(
      'buildMountPlan 需要 Profile 对象：收到 ' + (profile === null ? 'null' : typeof profile) +
        '。Profile 是 CEP 下发的执行说明，字段语义全部依赖它的形状。'
    )
  }
  const settings = isPlainObject(options) ? options : {}
  const providers = Array.isArray(profile.providers) ? profile.providers : []
  const tools = Array.isArray(profile.tools) ? profile.tools : []
  const hostSupportsCli = settings.hostSupportsCli !== false
  const environment = {
    pathRoots: isPlainObject(settings.pathRoots) ? settings.pathRoots : null,
    nodeExecutable: typeof settings.nodeExecutable === 'string' ? settings.nodeExecutable : '',
    providerEnv: isPlainObject(settings.providerEnv) ? settings.providerEnv : {}
  }

  const warnings = []
  const promptTools = []
  const skills = []
  const cliTools = []
  const toolArguments = {}
  const groups = new Map()

  let legacyHttpEndpoint = null

  for (const rawTool of tools) {
    if (isPlainObject(rawTool) === false) continue
    const name = typeof rawTool.name === 'string' ? rawTool.name.trim() : ''
    if (name === '') {
      warnings.push('Profile 里有一个工具没有 name，已跳过：它在宿主侧无法被调用。')
      continue
    }

    const rawChannel = typeof rawTool.channel === 'string' ? rawTool.channel.trim() : ''
    const missing = rawChannel === '' ? resolveMissingChannel(rawTool) : null
    const channel = rawChannel === '' ? missing.channel : rawChannel
    if (RECOGNIZED_CHANNELS.includes(channel) === false) {
      warnings.push('工具 ' + name + ' 的 channel 取值 ' + channel + ' 本运行时不认识，已跳过接入。')
      continue
    }

    const constraints = isPlainObject(rawTool.constraints) ? rawTool.constraints : {}
    const description = typeof rawTool.description === 'string' ? rawTool.description : ''

    if (channel === 'skill') {
      const config = isPlainObject(rawTool.channel_config) ? rawTool.channel_config : {}
      const skillName = typeof config.name === 'string' ? config.name.trim() : ''
      const skillPath = typeof config.path === 'string' ? config.path.trim() : ''
      if (skillName === '' && skillPath === '') {
        throw new MountConfigError(
          '工具 ' + name + ' 的 channel=skill 但 channel_config.name 与 channel_config.path 都为空：' +
            '宿主既不知道挂哪份 Skill 也不知道去哪读，等于这条能力不存在。',
          { toolName: name }
        )
      }
      const root = resolveRootHint(config.root_hint, environment.pathRoots, name)
      skills.push({
        name: skillName,
        path: anchorDeclaredPath(skillPath, root),
        providerKey: resolveProviderKey(rawTool, channel, fingerprint8(endpointSignature(config)), providers)
      })
      promptTools.push({ name, channel, description, constraints, serverName: '' })
      continue
    }

    if (channel === 'cli') {
      const config = isPlainObject(rawTool.channel_config) ? rawTool.channel_config : {}
      const command = typeof config.command === 'string' ? config.command.trim() : ''
      if (command === '') {
        throw new MountConfigError(
          '工具 ' + name + ' 的 channel=cli 需要 channel_config.command（要执行的程序），当前为空：' +
            '没有命令就无法以命令行方式接入。',
          { toolName: name }
        )
      }
      const root = resolveRootHint(config.root_hint, environment.pathRoots, name)
      cliTools.push({
        name,
        providerKey: resolveProviderKey(rawTool, channel, fingerprint8(endpointSignature(config)), providers),
        command: anchorCommandPath(command, root, environment.nodeExecutable),
        argsTemplate: typeof config.args_template === 'string' ? config.args_template : ''
      })
      if (hostSupportsCli === false) {
        warnings.push(
          '工具 ' + name + ' 的 channel 为 cli：宿主只接受 MCP 形态的工具白名单，' +
            '该工具在本宿主里不会对模型可见。若需要它可用，请把该 Provider 改为 mcp 通道，' +
            '或改用支持命令行通道的宿主。'
        )
      }
      const defaults = mergeDefaultLayers(config, rawTool)
      if (hasAnyKey(defaults)) toolArguments[name] = defaults
      promptTools.push({ name, channel, description, constraints, serverName: '' })
      continue
    }

    if (channel === 'http') {
      if (missing !== null && missing.legacy === true) {
        // channel 与 channel_config 都缺失：按 http 走代理是唯一确定可行的通路。
        // 这类旧 Profile 在改造前就是这么工作的，因此不额外告警，只登记代理地址；
        // 首条声明决定地址，保证同一份 Profile 每次构建得到同一个 debugEndpoint。
        if (legacyHttpEndpoint === null) {
          const providerKey = resolveProviderKey(
            rawTool,
            channel,
            fingerprint8(endpointSignature(rawTool.channel_config)),
            providers
          )
          legacyHttpEndpoint = '/v1/providers/' + providerKey + '/read'
        }
      } else {
        warnings.push(
          '工具 ' + name + ' 的 channel 为 http：该通道只经 CEP 代理读取，属于调试通道，不进入白名单。'
        )
      }
      promptTools.push({ name, channel, description, constraints, serverName: '' })
      continue
    }

    const fingerprint = fingerprint8(endpointSignature(rawTool.channel_config))
    const providerKey = resolveProviderKey(rawTool, channel, fingerprint, providers)
    let group = groups.get(fingerprint)
    if (group === undefined) {
      group = { fingerprint, channelConfig: rawTool.channel_config, providerKeys: [], toolNames: [] }
      groups.set(fingerprint, group)
    }
    group.providerKeys.push(providerKey)
    group.toolNames.push(name)

    const defaults = mergeDefaultLayers(
      isPlainObject(rawTool.channel_config) ? rawTool.channel_config : {},
      rawTool
    )
    if (hasAnyKey(defaults)) toolArguments[name] = defaults

    promptTools.push({ name, channel, description, constraints, serverName: '' })
  }

  // providers 上只声明了 skill 通道的 Provider 也要补进 skills：
  // Skill 不是工具，无法从 tools 维度发现，漏掉它等于漏掉一整段行为指引。
  for (const provider of providers) {
    if (isPlainObject(provider) === false) continue
    const providerChannel = typeof provider.channel === 'string' && provider.channel.trim() !== ''
      ? provider.channel.trim()
      : DEFAULT_CHANNEL
    if (providerChannel !== 'skill') continue
    const providerKey = typeof provider.provider_id === 'string' ? provider.provider_id.trim() : ''
    const config = isPlainObject(provider.channel_config) ? provider.channel_config : {}
    const skillName = typeof config.name === 'string' ? config.name.trim() : ''
    const skillPath = typeof config.path === 'string' ? config.path.trim() : ''
    if (skillName === '' && skillPath === '') continue
    const existed = skills.some((item) => item.name === skillName && item.path === anchorDeclaredPath(skillPath, resolveRootHint(config.root_hint, environment.pathRoots, providerKey)))
    if (existed) continue
    const root = resolveRootHint(config.root_hint, environment.pathRoots, providerKey)
    skills.push({
      name: skillName,
      path: anchorDeclaredPath(skillPath, root),
      providerKey: providerKey === '' ? 'endpoint_' + fingerprint8(endpointSignature(config)) : providerKey
    })
  }

  const namedGroups = assignServerNames(groups)
  const mcpServers = {}
  const allowedTools = []
  for (const group of namedGroups) {
    const entry = normalizeMcpServer(group.channelConfig, {
      toolName: group.toolNames[0],
      pathRoots: environment.pathRoots,
      nodeExecutable: environment.nodeExecutable,
      providerEnv: environment.providerEnv
    })
    mcpServers[group.name] = entry
    for (const toolName of group.toolNames) {
      allowedTools.push('mcp__' + group.name + '__' + toolName)
    }
  }

  const serverNameOfTool = new Map()
  for (const group of namedGroups) {
    for (const toolName of group.toolNames) serverNameOfTool.set(toolName, group.name)
  }
  for (const tool of promptTools) {
    if (tool.channel !== 'mcp') continue
    const serverName = serverNameOfTool.get(tool.name)
    if (serverName !== undefined) tool.serverName = serverName
  }

  const sortedServers = {}
  for (const key of Object.keys(mcpServers).sort()) sortedServers[key] = mcpServers[key]

  const prompt = buildPrompt({
    sections: normalizeStableSections(profile),
    tools: promptTools,
    includeSectionSource: settings.includeSectionSource === true
  })

  const deniedTools = Array.isArray(settings.deniedTools)
    ? settings.deniedTools.filter((item) => typeof item === 'string')
    : DEFAULT_DENIED_TOOLS.slice()

  return {
    profileName: typeof profile.profile_name === 'string' ? profile.profile_name : '',
    specVersion: typeof profile.spec_version === 'string' && profile.spec_version.trim() !== ''
      ? profile.spec_version
      : 'unknown',
    specHash: typeof profile.spec_hash === 'string' ? profile.spec_hash : '',
    systemPrompt: prompt.systemPrompt,
    stableSections: prompt.stableSections,
    mcpServers: sortedServers,
    allowedTools: dedupeSorted(allowedTools),
    skills,
    cliTools,
    toolArguments,
    deniedTools,
    warnings,
    debugEndpoint: typeof profile.debug_fetch_endpoint === 'string' && profile.debug_fetch_endpoint.trim() !== ''
      ? profile.debug_fetch_endpoint.trim()
      : legacyHttpEndpoint
  }
}

/**
 * 解析 channel 缺失时该回落到哪个通道。
 *
 * 两种输入的「信息量」不同，不能统一成一种：
 *   - channel_config 存在且带 transport：接入描述已经说明怎么接，按 mcp 直连；
 *   - channel_config 缺失或为空：什么都没有，声称 mcp 只会得到「缺 transport」的错误，
 *     把一个「不知道」硬说成「知道，是 mcp」；此时按 http（经 CEP 代理取数）是唯一
 *     确定可行的通路，也是改造前旧 Profile 的历史行为。
 * 反过来也不能统一成 http：那会让「channel 忘了写但 channel_config 写全了」的
 * Profile 被无谓地绕回代理，白丢直连能力。
 * @param {object} tool 工具对象。
 * @returns {{channel: string, legacy: boolean}} 回落通道与是否属于旧 Profile 形态。
 */
export function resolveMissingChannel(tool) {
  const config = isPlainObject(tool.channel_config) ? tool.channel_config : null
  const hasTransport = config !== null && typeof config.transport === 'string' && config.transport.trim() !== ''
  if (hasTransport) return { channel: 'mcp', legacy: false }
  return { channel: 'http', legacy: true }
}

/**
 * 从接入计划里取出可自动放行的工具名。
 *
 * 规则：只保留 mcp__<server>__<tool> 形态（三段、段非空、字符集 [A-Za-z0-9_-]）；
 * 去重并按字典序升序。宿主自带工具（Bash、Read、TodoWrite）、skill 与 cli 通道的
 * 工具、形态不完整的名字一律丢弃。
 *
 * 为什么必须是白名单而不是黑名单：四层防御里任何一层失效，剩下三层仍要能兜住；
 * 混进一个 Bash 就等于把只读分析助手变成了有 shell 的机器。
 * @param {unknown} plan MountPlan。
 * @returns {string[]} 白名单。
 */
export function buildAllowlist(plan) {
  const allowed = isPlainObject(plan) && Array.isArray(plan.allowedTools) ? plan.allowedTools : []
  const names = allowed.filter((item) => isMcpToolName(item))
  return dedupeSorted(names)
}

/**
 * 判断名字是否是完整的 mcp__server__tool 形态。
 *
 * 用双下划线切分后必须恰好三段：这样 mcp__a__b__c（四段）与 mcp____（空段）都会被
 * 丢掉，而不是被宽松匹配成某个不存在的工具。
 * @param {unknown} name 待判定名字。
 * @returns {boolean} 形态完整时返回 true。
 */
export function isMcpToolName(name) {
  if (typeof name !== 'string') return false
  const parts = name.split('__')
  if (parts.length !== 3) return false
  if (parts[0] !== 'mcp') return false
  return parts.every((part) => part !== '' && /^[A-Za-z0-9_-]+$/.test(part))
}

/**
 * 给每个端点分组分配 server 名。
 *
 * 基名取组内 Provider 名字典序最小者清洗后的结果，保证同一份 Profile 换个工具顺序
 * 也得到同一个名字。清洗后撞名时按端点指纹字典序分配：先者保留基名，其余追加
 * __指纹；仍冲突再追加 _2、_3。
 * @param {Map<string, object>} groups 端点指纹到分组的映射。
 * @returns {Array<object>} 已带 name 的分组，按 server 名升序。
 */
export function assignServerNames(groups) {
  const ordered = [...groups.values()].sort((left, right) => {
    if (left.fingerprint === right.fingerprint) return 0
    return left.fingerprint < right.fingerprint ? -1 : 1
  })
  const used = new Set()
  for (const group of ordered) {
    const candidates = group.providerKeys.slice().sort()
    const base = sanitizeServerName(candidates.length > 0 ? candidates[0] : 'endpoint_' + group.fingerprint)
    let name = base
    if (used.has(name)) {
      name = base + '__' + group.fingerprint
      let suffix = 2
      while (used.has(name)) {
        name = base + '__' + group.fingerprint + '_' + String(suffix)
        suffix += 1
      }
    }
    used.add(name)
    group.name = name
  }
  return ordered.slice().sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

/**
 * 去重并按字典序升序输出字符串数组。
 * @param {string[]} values 原始数组。
 * @returns {string[]} 去重排序后的数组。
 */
function dedupeSorted(values) {
  return [...new Set(values)].sort()
}
