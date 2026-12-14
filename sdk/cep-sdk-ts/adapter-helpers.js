/**
 * 适配器助手（adapter-helpers）：每个宿主都要做、也都各自写错过一遍的三件事。
 *
 * 【为什么必须收进 SDK】
 *   1. 白名单闸门：宿主回调给的工具名有时是全名 mcp__server__tool、有时是裸名 tool。
 *      AgentScope 的 get_tool 要裸名、list_tools 返回全名，这个不对称每个宿主都踩一次。
 *      判定依据必须是 MountPlan.allowedTools（不是宿主自己的工具清单），且默认拒绝。
 *   2. 工具入参视图：MountPlan.toolArguments 是按工具名索引的「已合并默认参数表」，而
 *      mergeToolArguments 要的是 {name, argument_defaults}。三个适配器各写过一遍包装，
 *      写错的表现是「默认参数没生效」，服务端只会回「参数不合法」，看不出根因。
 *   3. 工具结果取文本：DSH 的返回到 {text}，Claude 的 content 是块数组，AgentScope 的
 *      ToolChunk.content 也是块数组。把块数组当字符串取会得到长度 0——数据明明在，
 *      代码却认为没有。这个坑三个宿主各踩过一次。
 *
 * 这三件事与宿主无关：它们只消费接入计划与服务端形状。留在适配器里的后果是接第四个
 * 宿主就再写第四遍，而且大概率把 content 数组的坑再踩一次。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { isPlainObject } from './errors.js'

/** MCP 工具名前缀：与 MountPlan.allowedTools 的约定一致。 */
const MCP_TOOL_PREFIX = 'mcp__'

/**
 * 去首尾空白；非字符串一律按空串处理。
 * @param {unknown} value 待取值。
 * @returns {string} 规整后的字符串。
 */
function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 从工具名里取裸名。
 *
 * 为什么要从后往前找 '__'：服务名本身可能含 '__'——接入端点撞名时 SDK 会给服务名追加
 * __指纹（例如 a_b__cafa3589），于是白名单里会出现 mcp__a_b__cafa3589__tool_b 这种四段
 * 形式。按固定三段切分会把这类工具整条丢掉，而它恰恰是「不同端点必须区分」那条规则的
 * 产物。裸名永远是最后一个 '__' 之后的部分。
 * @param {unknown} toolName 全名或裸名。
 * @returns {string} 裸名；拆不开时原样返回。
 */
function bareNameOf(toolName) {
  const raw = trimmed(toolName)
  if (raw.startsWith(MCP_TOOL_PREFIX) === false) return raw
  const rest = raw.slice(MCP_TOOL_PREFIX.length)
  const cut = rest.lastIndexOf('__')
  if (cut <= 0) return raw
  const bare = rest.slice(cut + 2)
  return bare === '' ? raw : bare
}

/**
 * 判断是不是可解析的 MCP 全名（mcp__server__tool）。
 * @param {unknown} toolName 工具名。
 * @returns {boolean} 能拆出非空 server 与 tool 时返回 true。
 */
function isFullMcpName(toolName) {
  const raw = trimmed(toolName)
  if (raw.startsWith(MCP_TOOL_PREFIX) === false) return false
  return bareNameOf(raw) !== raw
}

/**
 * 从数组里取非空字符串条目（deniedTools 与 allowedTools 的公共口径）。
 * @param {unknown} value 待取数组。
 * @returns {string[]} 去首尾空白后的非空字符串。
 */
function nonEmptyStrings(value) {
  if (Array.isArray(value) === false) return []
  const result = []
  for (const item of value) {
    const name = trimmed(item)
    if (name !== '') result.push(name)
  }
  return result
}

/**
 * 判断某个工具名是否允许调用。
 *
 * 判定顺序（顺序即优先级）：
 *   1. 空名：无法判定，按默认拒绝，并在 reason 里指出这是宿主接线问题；
 *   2. deniedTools：显式拒绝优先于白名单。全名精确命中、裸名同义命中都算命中；
 *   3. allowedTools：全名要求精确命中（防止把 mcp__b__query 当成 mcp__a__query 放行，
 *      那会把请求发给错误的 server）；裸名按同义命中（裸名没有 server 信息，只能这样配对）；
 *   4. 都不在：默认拒绝，并在 reason 里写清下一步该找谁、改什么。
 *
 * 为什么 reason 必须可操作：只说「不允许」的报错会让宿主侧的人去改适配器——而正确的
 * 处置是让 CEP 在 Profile 里声明这项能力。责任方写错的报错比没有报错更贵。
 * @param {unknown} plan 接入计划（读 allowedTools 与 deniedTools）。
 * @param {unknown} toolName 宿主给出的工具名（全名或裸名都接受）。
 * @returns {{allowed: boolean, reason: string, bareName: string}} 判定结果。
 */
export function isToolAllowed(plan, toolName) {
  const raw = trimmed(toolName)
  const bareName = bareNameOf(raw)

  if (raw === '') {
    return {
      allowed: false,
      reason:
        '工具名为空：无法判定是否在白名单内，按默认拒绝处理。' +
        '这是宿主接线的问题（回调没有给出工具名），不是 Profile 的问题：' +
        '先修宿主侧的取值来源，再谈放行。',
      bareName
    }
  }

  const denied = nonEmptyStrings(isPlainObject(plan) ? plan.deniedTools : null)
  for (const entry of denied) {
    if (entry === raw || entry === bareName || bareNameOf(entry) === bareName) {
      return {
        allowed: false,
        reason:
          '工具 ' + raw + ' 在 deniedTools 显式拒绝清单里：显式拒绝优先于白名单，不得调用。' +
          '若确实需要，应由 CEP 在 Profile 的 deniedTools 里去掉它并重新下发，' +
          '而不是由运行时临时放行。',
        bareName
      }
    }
  }

  const allowed = nonEmptyStrings(isPlainObject(plan) ? plan.allowedTools : null)
  const full = isFullMcpName(raw)
  for (const entry of allowed) {
    if (entry === raw) return { allowed: true, reason: '', bareName }
    if (full === false && bareNameOf(entry) === raw) {
      return { allowed: true, reason: '', bareName }
    }
  }

  return {
    allowed: false,
    reason:
      '工具 ' + raw + ' 不在本场景的 Profile 工具清单里（MountPlan.allowedTools 白名单）：' +
      '默认拒绝，不得调用。若这是必需的取数能力，应由 CEP 在 Profile 的 tools 里声明并重新下发，' +
      '而不是由运行时临时放行。',
    bareName
  }
}

/**
 * 从接入计划造一个 mergeToolArguments 能吃的工具视图。
 *
 * 接入计划的 toolArguments 已经是「channel_config.default_arguments 与
 * tool.argument_defaults 合并后」的结果，把它当成 argument_defaults 一层传入，合并结果
 * 与直接传 Profile 工具对象一致；换掉的收益是适配器不必再认识 Profile 的工具结构。
 *
 * 全名与裸名都接受：toolArguments 以 Profile 原名（裸名）为键，白名单以全名为键，
 * 适配器内部两种名字都在用。这里一次收敛，免得每个调用点各猜一遍——猜错的表现是
 * 「默认参数没生效」，而服务端只会回参数不合法。
 *
 * 表里没有这个工具时返回空默认参数而不是抛错：默认参数是可选的缺省，不是前提；
 * 为了一个不存在的缺省让整次调用崩掉，正是「取不到数」的另一种写法。
 * @param {unknown} plan 接入计划（读 toolArguments）。
 * @param {unknown} toolName 工具名（全名或裸名都接受）。
 * @returns {{name: string, argument_defaults: object}} 喂给 mergeToolArguments 的视图。
 */
export function toolArgumentView(plan, toolName) {
  const raw = trimmed(toolName)
  const bareName = bareNameOf(raw)
  const table = isPlainObject(plan) && isPlainObject(plan.toolArguments) ? plan.toolArguments : {}
  const keys = raw === bareName || raw === '' ? [raw] : [raw, bareName]

  let defaults = null
  for (const key of keys) {
    if (key === '') continue
    const candidate = table[key]
    if (isPlainObject(candidate) === false) continue
    if (Object.keys(candidate).length > 0) {
      defaults = candidate
      break
    }
    if (defaults === null) defaults = candidate
  }

  // 浅拷贝：调用方可能往合并结果里写，但绝不能改到接入计划本体——计划是挂载期产物，
  // 被一次调用改脏之后，后续每一轮都会带上那次调用的临时参数。
  return {
    name: bareName,
    argument_defaults: defaults === null ? {} : Object.assign({}, defaults)
  }
}

/**
 * 从宿主返回里取出真正的文本。
 *
 * 必须同时认这几种形态（都是实测出现过的）：
 *   - 字符串：最常见；
 *   - 块数组：Claude 的 tool_result.content、AgentScope 的 ToolChunk.content，
 *     元素形如 {type: 'text', text: '...'}；只取 type 为 text 的块，按顺序换行拼接；
 *   - 嵌套对象：DSH 的返回值是 {text}，另一些宿主包一层 {content} 或 {output}；
 *   - null / 空数组：没有内容，返回空串。
 *
 * 【为什么不能 JSON.stringify 整个对象】那样得到的是转义后的结构（引号、type 字段），
 * 不是证据文本；模型引用它会把「块结构」当成来源正文，账本与审计都对不上。
 *
 * 【为什么取不到时返回空串而不是抛错】调用方要能区分「没内容」与「报错」：前者是事实
 * （工具确实没返回），后者是故障。把两者合成异常，摘要与账本就只能写成「不知道」。
 * @param {unknown} value 宿主返回（字符串、块数组、嵌套对象或空值）。
 * @returns {string} 取到的文本；没有任何文本时为空串。
 */
export function extractToolResultText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value

  if (Array.isArray(value)) {
    const parts = []
    for (const item of value) {
      if (typeof item === 'string') {
        if (item !== '') parts.push(item)
        continue
      }
      if (item === null || typeof item !== 'object') continue
      // 只认 type 为 text 的块：image、tool_use、thinking 都不是证据正文。
      if (item.type !== 'text') continue
      if (typeof item.text === 'string' && item.text !== '') parts.push(item.text)
    }
    return parts.join('\n')
  }

  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (value.content !== undefined) return extractToolResultText(value.content)
    if (value.output !== undefined) return extractToolResultText(value.output)
    return ''
  }

  // 数字与布尔当作可读文本：它们本身就是值，丢掉会让「返回 0」看起来像「没有返回」。
  return String(value)
}
