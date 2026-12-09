/**
 * 系统提示词构建（system-prompt）：把 Profile 的稳定段拼成一段可复用的前缀。
 *
 * 【为什么不把工具清单也塞进来】
 * 稳定段（stable_sections）是「角色与约束」这类不随任务变化的段落，它的价值在于
 * 恒定：同一份 Profile 每次构建得到逐字节相同的前缀，宿主的提示词缓存才能命中。
 * 工具清单虽然也来自 Profile，但它是否要被念给模型听取决于宿主怎么接入（MCP 接入
 * 时工具描述由协议自己带给模型，再念一遍是重复）。因此这里拆成两件事：
 *   buildSystemPrompt(profile)              只拼稳定段，保证确定性；
 *   buildToolPolicySection(profile, plan)   把口径常量写成附加段，由调用方决定是否拼接。
 *
 * 【确定性为什么是硬要求】
 * 上一版运行时的问题之一就是每轮重新组装上下文：同样的场景、同样的配置，两轮之间
 * 前缀不一致，宿主侧缓存全部失效，且「同一问题两次回答依据不同」无法复现。稳定段
 * 因此严格按 Profile 给出的顺序拼接，不排序、不去重、不补空段。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

/**
 * 把 Profile 的稳定段拼成 system prompt 正文。
 *
 * 参数:
 *   profile: 校验过的 Profile。
 *   options.includeSectionSource: 是否在段首标注来源 URI，缺省 false。
 *     来源标注对调试有用，但会污染提示词前缀，故缺省关闭。
 *
 * 返回:
 *   string。没有任何可用稳定段时返回空串，由调用方决定这是不是致命问题。
 */
export function buildSystemPrompt(profile, options) {
  const settings = options === null || options === undefined ? {} : options
  const includeSource = settings.includeSectionSource === true
  const sections = Array.isArray(profile.stable_sections) ? profile.stable_sections : []
  const parts = []
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
    const content = typeof section.content === 'string' ? section.content : ''
    if (content.trim() === '') continue
    const name = typeof section.section === 'string' && section.section !== ''
      ? section.section
      : 'unnamed'
    const source = typeof section.source === 'string' && section.source !== ''
      ? section.source
      : null
    const heading = includeSource && source !== null
      ? '## ' + name + '（来源 ' + source + '）'
      : '## ' + name
    parts.push(heading + '\n' + content.trim())
  }
  return parts.join('\n\n')
}

/**
 * 把工具与已固化的口径常量写成一段附加说明。
 *
 * 【为什么要把口径常量念给模型】
 * 口径三键（measure、definition_version、valid_from）是 Profile 固化下来的场景级
 * 常量。工具自身只知道「要查哪个指标」，不知道「按哪个版本查」；把这几个常量写进
 * 提示词，模型才会在调用时把它们原样带上，多轮对话里不含指标名的追问也不会丢版本。
 * 这正是改造前第二轮静默丢 definition_version 的修法。
 *
 * 参数:
 *   profile: 校验过的 Profile。
 *   plan: mcp-mount 生成的挂载计划（用于标注该工具挂在哪个 server 上）。
 *
 * 返回:
 *   string。没有工具时返回空串。
 */
export function buildToolPolicySection(profile, plan) {
  const tools = Array.isArray(profile.tools) ? profile.tools : []
  if (tools.length === 0) return ''
  const serverOf = new Map()
  if (plan !== null && plan !== undefined && Array.isArray(plan.tools)) {
    for (const item of plan.tools) serverOf.set(item.name, item.serverName)
  }
  const lines = ['## 可用工具与口径']
  lines.push('只可使用下列工具；未列出的工具（含宿主自带的 Bash、Read、Write 等）对本场景一律不可用。')
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    const description = typeof tool.description === 'string' ? tool.description.trim() : ''
    const channel = typeof tool.channel === 'string' && tool.channel !== '' ? tool.channel : 'mcp'
    lines.push('')
    lines.push('- ' + name + '（通道 ' + channel + '）：' + description)
    const constraints = tool.constraints !== null && typeof tool.constraints === 'object'
      ? tool.constraints
      : {}
    for (const key of ['measure', 'definition_version', 'valid_from']) {
      const value = constraints[key]
      if (typeof value === 'string' && value !== '') {
        lines.push('  ' + key + '：' + value)
      }
    }
    const measures = Array.isArray(constraints.measures) ? constraints.measures : []
    if (measures.length > 1) {
      lines.push('  本场景还固化了这些口径版本，按问题涉及的指标取用：')
      for (const entry of measures) {
        if (entry === null || typeof entry !== 'object') continue
        const text = [entry.measure, entry.definition_version, entry.valid_from]
          .filter((item) => typeof item === 'string' && item !== '')
          .join(' / ')
        if (text !== '') lines.push('  - ' + text)
      }
    }
    if (constraints.require_source_uri === true) {
      lines.push('  回答用到的每个事实都必须带 source_uri，否则视为未取证。')
    }
    const serverName = serverOf.get(name)
    if (typeof serverName === 'string' && serverName !== '') {
      lines.push('  接入点：' + serverName + '（MCP）')
    }
  }
  return lines.join('\n')
}

/**
 * 组装本运行时实际下发给 SDK 的 system prompt。
 *
 * 参数:
 *   profile: 校验过的 Profile。
 *   plan: 挂载计划；为 null 时只出稳定段。
 *
 * 返回:
 *   string。
 */
export function composeSystemPrompt(profile, plan) {
  const stable = buildSystemPrompt(profile)
  const policy = buildToolPolicySection(profile, plan)
  if (policy === '') return stable
  if (stable === '') return policy
  return stable + '\n\n' + policy
}
