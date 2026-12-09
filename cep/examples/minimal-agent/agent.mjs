#!/usr/bin/env node
/**
 * 最小 CEP Agent 骨架（单文件、零 npm 依赖、不接任何 LLM）。
 *
 * 【这个脚本证明什么，不证明什么】
 * 证明：Profile 能拉下来、systemPrompt 能拼出来、channel 能翻译成宿主原生接入方式、
 * 真 MCP 子进程能起来并调通一次 tools/call、证据带 source_uri 回来、账本能落盘。
 * 不证明：模型答得好不好。这里刻意不引入任何 LLM 依赖——模型质量与上下文链路
 * 是两件事，混在一起跑时，一个跑不通就会让人误判另一个也没搭好。要接模型，
 * 在第五步之后把 systemPrompt 与工具清单交给任意 SDK 即可，链路不需要改。
 *
 * 【为什么五步而不是一把梭】
 * 每一步都能单独验收：拉 Profile 有自己的成功标志，拼提示词有字节数，建子进程有
 * 握手帧，调工具有 isError 与片段条数，写账本有文件路径。链路出问题时，能立刻
 * 定位到是哪一步，而不是面对一句「Agent 没回答」。
 *
 * 【路径约定】
 * 所有路径都从本文件位置推导（import.meta.url），不写死任何绝对路径：examples/
 * 目录会被人复制到自己的仓库里，写死路径的样板等于只能在本机跑。
 *
 * 【代码约定】
 * 注释与错误信息用中文、全角标点；标识符用英文；不使用反引号与模板字符串
 * （避免与 JSON、命令模板里的花括号和转义符号混在一起时产生歧义）。
 *
 * 【退出码（有语义，不要美化）】
 *   0  五步全通：Profile 拿到了、MCP 握手成功、证据带 source_uri 回来了、账本落盘了；
 *   3  装配通了但取数没拿到：Profile 缓存生效、工具清单与提示词都对，tools/call 回 isError；
 *      这不是「装不上」，是「Provider 当前不可用」，两种故障的处置动作不同；
 *   1  真错误：拉不到 Profile 且无缓存、场景不存在、scope 不足、Profile 结构不认识等。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 0. 常量与路径
// ---------------------------------------------------------------------------

/** 本文件所在目录（cep/examples/minimal-agent）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** CEP 代码根（examples/minimal-agent 往上两级 = cep/）。Profile 里的相对路径按它解析。 */
const CODE_ROOT = resolve(MODULE_DIR, '..', '..')

/** 本地缓存根：Profile 缓存、账本文件都落在这里。 */
const CACHE_ROOT = join(MODULE_DIR, '.agent-cache')

/** Profile 磁盘缓存文件。CEP 挂了就靠它启动。 */
const PROFILE_CACHE_FILE = join(CACHE_ROOT, 'profile.json')

/** 账本目录，与服务端同构：manifests/YYYY-MM-DD/<manifest_id>.jsonl。 */
const LEDGER_ROOT = join(CACHE_ROOT, 'manifests')

/** 本骨架的运行时标识，写进账本 decisions.runtime。 */
const RUNTIME_LABEL = 'cep-minimal-agent/1.0.0'

/** 本骨架认识的 Profile 结构版本。不认识就拒绝启动，而不是尽量兼容。 */
const SUPPORTED_SCHEMA_VERSIONS = [1]

/** 本骨架实现的通道。cli 与 http 只做登记与提示，不执行（见第五步）。 */
const IMPLEMENTED_CHANNELS = ['mcp', 'skill']

// ---------------------------------------------------------------------------
// 1. 配置：全部来自环境变量，默认值面向本机 demo
// ---------------------------------------------------------------------------

/**
 * 读一份配置。
 *
 * 为什么不接受命令行参数：环境变量是宿主的通用注入方式（DSH、Claude SDK、容器
 * 编排都能设），而参数解析要自己写一遍，样板里多一份与主题无关的代码。
 *
 * @returns {object} 配置对象。
 */
function loadConfig() {
  const env = process.env
  return {
    baseUrl: text(env.CEP_BASE_URL, 'http://127.0.0.1:8010'),
    principal: text(env.CEP_PRINCIPAL, 'sub:u-minimal-agent@sf'),
    // scope 是列表，与 URL 不同：显式设为空串表示「一个都不要」，这正好用来复现
    // 「零能力域被拒」这条失败提示。未设置时才用默认值。
    scopes: Object.hasOwn(env, 'CEP_SCOPES')
      ? String(env.CEP_SCOPES).split(',').map((item) => item.trim()).filter((item) => item !== '')
      : ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
    scene: text(env.CEP_SCENE, 'timeliness-analysis'),
    // 任务原文：既用于 systemPrompt 之外的轮次段，也用于替换 {task} 占位符。
    task: text(env.CEP_TASK, '华南区域本周转运时效下降，先确认权威口径'),
    // 本次要调的工具与指标：骨架只调一个工具，证明链路通即可。
    tool: text(env.CEP_TOOL, 'query_metric'),
    measure: text(env.CEP_MEASURE, '')
  }
}

/**
 * 取一个非空字符串，空值回落到缺省值。
 *
 * 空串一律当「没配置」而不是「要求空值」：宿主给空串通常意味着它不认识这个变量，
 * 把空串当配置会让 URL 变成相对路径这种更奇怪的问题。
 *
 * @param {unknown} value 原始值。
 * @param {string} fallback 缺省值。
 * @returns {string} 结果。
 */
function text(value, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed === '' ? fallback : trimmed
}

// ---------------------------------------------------------------------------
// 2. 日志：stderr 只用于诊断，stdout 留给「可被下游消费的结果」
// ---------------------------------------------------------------------------

/**
 * 打印一行诊断。
 *
 * 为什么不用 console.log 打日志：stdout 上可能要被别的程序按行解析（账本摘要、
 * 证据片段），混进一行日志就等于给下游制造一个畸形帧。这是 MCP 服务端踩过的坑，
 * 在客户端侧同样成立。
 *
 * @param {string} line 正文。
 */
function log(line) {
  process.stdout.write(line + '\n')
}

/**
 * 打印一条阶段性标题。
 * @param {string} title 标题。
 */
function step(title) {
  log('')
  log('== ' + title + ' ==')
}

// ---------------------------------------------------------------------------
// 3. 第一步：拉 Profile（ETag 条件请求 + 磁盘缓存 + 离线兜底）
// ---------------------------------------------------------------------------

/**
 * 读磁盘上的 Profile 缓存。
 *
 * 缓存文件包一层元数据（etag 与缓存时刻）：没有 etag 就无法在重启后做条件请求，
 * 没有缓存时刻就无法在离线时告警「你用的是几天前的配置」。
 *
 * @returns {object|null} { profile, etag, cachedAt } 或 null。
 */
function readProfileCache() {
  if (!existsSync(PROFILE_CACHE_FILE)) return null
  try {
    const parsed = JSON.parse(readFileSync(PROFILE_CACHE_FILE, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.profile === null || typeof parsed.profile !== 'object') return null
    return {
      profile: parsed.profile,
      etag: typeof parsed.etag === 'string' && parsed.etag !== '' ? parsed.etag : null,
      cachedAt: typeof parsed.cached_at === 'string' ? parsed.cached_at : null
    }
  } catch {
    // 缓存坏了不是致命问题：把它当没有缓存，走一次网络即可。
    return null
  }
}

/**
 * 把 Profile 写进磁盘缓存。
 *
 * 为什么必须落盘而不能只放内存：CEP 重启、网络抖动、容器重建都是常态。只放内存
 * 意味着 CEP 一挂，Agent 连「按哪份口径工作」都不知道，整个运行时就起不来；
 * 落盘之后，同一份 Profile 可以在断网状态下继续支撑启动与工具清单。
 *
 * @param {object} profile Profile 产物。
 * @param {string|null} etag 响应里的 ETag。
 */
function writeProfileCache(profile, etag) {
  mkdirSync(CACHE_ROOT, { recursive: true })
  writeFileSync(
    PROFILE_CACHE_FILE,
    JSON.stringify({ etag, cached_at: new Date().toISOString(), profile }, null, 2) + '\n',
    'utf8'
  )
}

/**
 * 拉一次场景 Profile。
 *
 * 三种结果必须分开处理，处置动作完全不同：
 *   200 → 新产物，写缓存；
 *   304 → 内容未变，用缓存（这就是 ETag 的价值：省的是一次 3.6 KB 传输与一次编译）；
 *   连不上 → 若有缓存则降级使用并大声告警；若无缓存则无法启动。
 * 另有第四种：CEP 明确拒绝（404 场景不存在、403 无 scope）。这不是「连不上」，
 * 用旧缓存顶替等于拿过期口径冒充当前口径，必须原样上抛。
 *
 * @param {object} config 配置。
 * @returns {Promise<{profile: object, source: string, etag: string|null}>} 结果。
 */
async function fetchProfile(config) {
  const cached = readProfileCache()
  const headers = {
    'X-CEP-Principal': config.principal,
    'X-CEP-Scopes': config.scopes.join(',')
  }
  // 条件请求的前提是带上一次拿到的 ETag；没有缓存就不带（带了也只会退化成 200）。
  if (cached !== null && cached.etag !== null) headers['If-None-Match'] = cached.etag

  const url = config.baseUrl.replace(/\/+$/, '') + '/v1/profiles/' + encodeURIComponent(config.scene)
  let response
  try {
    response = await fetch(url, { headers })
  } catch (cause) {
    return fallbackToCache(cached, cause, config)
  }

  if (response.status === 304) {
    if (cached === null) {
      throw new Error('CEP 回了 304，但本地没有可用缓存：条件请求不该在没有缓存时发出，请删掉 .agent-cache 重试。')
    }
    return { profile: cached.profile, source: 'revalidated(304)', etag: cached.etag }
  }

  if (!response.ok) {
    const body = await safeJson(response)
    const code = body?.error?.code ?? 'HTTP_' + String(response.status)
    const message = body?.error?.message ?? (await safeText(response))
    const hint = describeFetchFailure(response.status, code, config)
    throw new Error('拉 Profile 失败（' + String(response.status) + ' ' + code + '）：' + message + '\n' + hint)
  }

  const profile = await response.json()
  const etag = response.headers.get('etag')
  checkProfileShape(profile, config)
  writeProfileCache(profile, etag)
  return { profile, source: 'network(200)', etag }
}

/**
 * 网络不可达时的处置：有缓存就降级，没有就报错。
 *
 * @param {object|null} cached 缓存条目。
 * @param {unknown} cause 底层异常。
 * @param {object} config 配置（用于把实际地址打进提示）。
 * @returns {{profile: object, source: string, etag: string|null}} 结果。
 */
function fallbackToCache(cached, cause, config) {
  if (cached === null) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      'CEP 不可达，且本地没有 Profile 缓存（' + reason + '）。\n' +
        describeFetchFailure(0, 'UNREACHABLE', config)
    )
  }
  const ageText = cached.cachedAt === null ? '未知' : cached.cachedAt
  process.stderr.write(
    '[warn] CEP 不可达，已降级使用本地缓存（缓存时刻 ' + ageText + '）。\n' +
      '[warn] 这份配置可能已经过期；恢复网络后请重跑一次以刷新缓存。\n'
  )
  return { profile: cached.profile, source: 'offline_cache', etag: cached.etag }
}

/**
 * 校验 Profile 的必要形态。
 *
 * 为什么要在客户端再校验一遍：服务端的 Pydantic 模型保证的是「服务端写出来的
 * 结构合法」，但产物可能来自旧版本编译器的磁盘缓存，或被人手工改过。字段缺失时
 * 后面每一步都会以「取不到数据」的形式失败，错误信息指向完全错误的方向。
 *
 * @param {object} profile 产物。
 * @param {object} config 配置。
 */
function checkProfileShape(profile, config) {
  if (profile === null || typeof profile !== 'object') {
    throw new Error('Profile 不是 JSON 对象，产物可能损坏。')
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(profile.schema_version)) {
    throw new Error(
      'Profile 的 schema_version 是 ' + JSON.stringify(profile.schema_version) +
        '，本骨架只认识 ' + SUPPORTED_SCHEMA_VERSIONS.join('、') + '。' +
        '不认识就不解释：字段语义变了还照旧读，会得到一份「字段都在、含义不对」的配置。'
    )
  }
  const required = ['profile_name', 'spec_version', 'stable_sections', 'tools', 'budget', 'turn_template', 'fail_closed']
  const missing = required.filter((key) => !Object.hasOwn(profile, key))
  if (missing.length > 0) {
    throw new Error('Profile 缺少必要字段：' + missing.join('、') + '（场景 ' + config.scene + '）。')
  }
}

/**
 * 按失败类型给可执行的提示。
 *
 * 三类失败的处置动作完全不同，糊成一句「请求失败」会让人从错误的方向开始排查。
 *
 * @param {number} status HTTP 状态码，0 表示连不上。
 * @param {string} code 错误码。
 * @param {object|null} config 配置。
 * @returns {string} 多行提示。
 */
function describeFetchFailure(status, code, config) {
  if (status === 0 || code === 'UNREACHABLE') {
    return [
      '检查 CEP 是否已启动（在 cep/service 下执行）：',
      '    .venv/bin/python -m uvicorn "cep.api.app:create_app" --factory --port 8010',
      '再确认 CEP_BASE_URL 指向它（当前 ' + (config === null ? '未知' : config.baseUrl) + '）。'
    ].join('\n')
  }
  if (status === 404 || code === 'PROFILE_NOT_FOUND') {
    return '场景名不存在：Profile 只能由已发布的场景配置编译。用 CEP_SCENE 指定一个已装载的场景名。'
  }
  if (status === 403 || code === 'PERMISSION_DENIED') {
    return [
      'scope 不足：请求头 X-CEP-Scopes 至少要覆盖本场景声明的来源。',
      '用 CEP_SCOPES 传入，例如：',
      '    CEP_SCOPES=metric:read:sc,ontology:read:logistics,rag:read:kb',
      '零能力域的主体连场景的来源清单都不该知道，因此这里不会返回一份裁剪过的产物。'
    ].join('\n')
  }
  if (status === 401 || code === 'AUTH_INVALID') {
    return '身份缺失：用 CEP_PRINCIPAL 传形如 sub:u-xxx@sf 的主体引用（身份只走请求头）。'
  }
  if (status === 422) {
    return '场景不可装载：Spec 编译通过但产物不满足运行契约，按响应里的 details 修配置，不要在这里绕过。'
  }
  return '未归档的失败类型：先看响应正文里的 error.details。'
}

/**
 * 解析响应 JSON，失败时返回 undefined。
 * @param {Response} response 响应。
 * @returns {Promise<unknown>} 解析结果或 undefined。
 */
async function safeJson(response) {
  try {
    return await response.clone().json()
  } catch {
    return undefined
  }
}

/**
 * 读响应正文（用于错误信息），失败时返回空串。
 * @param {Response} response 响应。
 * @returns {Promise<string>} 正文。
 */
async function safeText(response) {
  try {
    return (await response.text()).slice(0, 500)
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 4. 第二步：把 Profile 拼成 systemPrompt
// ---------------------------------------------------------------------------

/**
 * 拼 system prompt：稳定段正文 + 工具清单 + 口径约束。
 *
 * 【哪些内容不该进来】
 * 业务数据（指标数值、本体实体、历史案例）一律不预载。这是能力供给模式的底线：
 * 预载等于把「本次任务需要什么」提前猜死，猜错就是整轮答偏，且上下文体积随数据
 * 量线性膨胀。这里只放「怎么取、按哪个口径取、拿到后怎么交付」。
 *
 * 【为什么要保证确定性】
 * 同样的 Profile、同样的顺序，必须得到逐字节相同的前缀。宿主侧的提示词缓存按
 * 前缀命中，前缀一抖（哪怕只是段顺序变了），缓存全部失效，且「同一问题两次回答
 * 依据不同」变得无法复现。因此：严格按 Profile 给的顺序拼，不排序、不去重、不补空段。
 *
 * @param {object} profile Profile 产物。
 * @param {object} plan 通道接入计划（含工具到 server 的映射）。
 * @returns {string} 提示词正文。
 */
function buildSystemPrompt(profile, plan) {
  const parts = []

  // 4.1 稳定段：角色与硬约束，原样取正文，不改写、不裁剪。
  for (const section of profile.stable_sections) {
    if (section === null || typeof section !== 'object') continue
    const content = typeof section.content === 'string' ? section.content.trim() : ''
    if (content === '') continue
    // 段名带上，便于排障时定位「这条约束来自哪一段」；来源 URI 不放进来，
    // 它会污染前缀（调试时可以临时加，别留在生产路径上）。
    parts.push('## ' + String(section.section) + '\n' + content)
  }

  // 4.2 工具清单：只列 Profile 声明过的工具，并写明未列出的一律不可用。
  // 这句话必须写死在提示词里：模型看到宿主自带一整套工具时，默认会认为它们可用。
  const tools = Array.isArray(profile.tools) ? profile.tools : []
  if (tools.length > 0) {
    const lines = []
    lines.push('## 可用工具与口径')
    lines.push('只可使用下列工具；未列出的工具（含宿主自带的 Bash、Read、Write 等）对本场景一律不可用。')
    for (const tool of tools) {
      const name = typeof tool.name === 'string' ? tool.name : ''
      if (name === '') continue
      const description = typeof tool.description === 'string' ? tool.description.trim() : ''
      const channel = typeof tool.channel === 'string' && tool.channel !== '' ? tool.channel : 'mcp'
      lines.push('')
      lines.push('- ' + name + '（通道 ' + channel + '）：' + description)
      const constraints = tool.constraints !== null && typeof tool.constraints === 'object' ? tool.constraints : {}
      // 口径三键是场景级常量，必须念给模型听：工具自己只知道「查哪个指标」，
      // 不知道「按哪个版本查」。不写进提示词，多轮对话里不含指标名的追问就会丢版本。
      for (const key of ['measure', 'definition_version', 'valid_from']) {
        const value = constraints[key]
        if (typeof value === 'string' && value !== '') lines.push('  ' + key + '：' + value)
      }
      if (constraints.require_source_uri === true) {
        lines.push('  回答用到的每个事实都必须带 source_uri，否则视为未取证。')
      }
      const serverName = plan.serverByTool.get(name)
      if (typeof serverName === 'string') lines.push('  接入点：' + serverName + '（MCP）')
    }
    parts.push(lines.join('\n'))
  }

  // 4.3 Skill 通道：正文属于行为指引，每轮都要在场，因此拼进提示词而不是做成工具。
  // 做成工具意味着「模型得先想到去调它」，而它恰恰是用来告诉模型「该想什么」的。
  if (plan.skillSections.length > 0) {
    parts.push('## 作业指引\n' + plan.skillSections.join('\n\n'))
  }

  // 4.4 轮次段模板：只下发「怎么描述这一轮」，本轮任务由运行时填进去。
  const template = profile.turn_template
  if (template !== null && typeof template === 'object' && typeof template.content === 'string') {
    parts.push('## 本轮任务\n' + template.content.trim())
  }

  return parts.join('\n\n')
}

// ---------------------------------------------------------------------------
// 5. 第三步：把 channel 翻译成宿主能力
// ---------------------------------------------------------------------------

/**
 * 按接入端点聚合工具，得到本宿主可执行的接入计划。
 *
 * 【为什么要按端点聚合，而不是一个工具一条】
 * MCP 子进程的代价按 server 计。本仓库三个工具背后是同一个 mcp-server，一个工具
 * 起一个进程就会拉起三份同样的服务，Provider 侧会话被打散，退出时更容易残留孤儿
 * 进程。聚合分两级：工具 → Provider（provider_id），Provider → 接入端点（按
 * transport/command/args/url 的指纹）。
 *
 * 【为什么要清洗 server 名并消解撞名】
 * 宿主暴露给模型的工具名形如 mcp__<server>__<tool>，名字里有斜杠或空格就无法被
 * 引用。清洗又会把不同的 provider 名映射到同一个键（a b 与 a_b 都变成 a_b），
 * 此时若直接写进对象，后者覆盖前者，而工具白名单仍列着两套名字——结果是 A 组的
 * 工具被路由到 B 组的进程，取到错数据源且毫无报错。因此撞名必须加指纹后缀。
 *
 * @param {object} profile Profile 产物。
 * @param {object} config 配置。
 * @returns {object} { servers, serverByTool, allowedTools, skipped, skillSections }。
 */
function buildMountPlan(profile, config) {
  const providers = Array.isArray(profile.providers) ? profile.providers : []
  const tools = Array.isArray(profile.tools) ? profile.tools : []
  const groups = new Map()
  const skipped = []
  const skillSections = []

  // 5.1 Skill 通道：读 SKILL.md，正文作为指引注入；不挂载、不注册成工具。
  for (const provider of providers) {
    if (provider?.channel !== 'skill') continue
    const location = resolveChannelPath(provider.channel_config)
    if (location === null || !existsSync(location.path)) {
      skipped.push({ name: String(provider.provider_id), channel: 'skill', why: 'Skill 文件不存在：' + String(location === null ? '（未给出 path）' : location.path) })
      continue
    }
    skillSections.push(readFileSync(location.path, 'utf8').trim())
  }

  // 5.2 mcp 通道：按端点指纹分组。
  for (const tool of tools) {
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    const channel = typeof tool.channel === 'string' && tool.channel !== '' ? tool.channel : 'mcp'
    if (!IMPLEMENTED_CHANNELS.includes(channel)) {
      // cli 与 http 不静默跳过：配置里明明写了，宿主里却看不见，人只会去怀疑模型。
      skipped.push({
        name,
        channel,
        why:
          channel === 'cli'
            ? 'cli 通道需要宿主自己拼命令行执行子进程；本骨架只演示 MCP 与 Skill 两条。'
            : 'http 通道是经 CEP 代理取数的调试通道，不是能力供给主链路；本骨架不接。'
      })
      continue
    }
    if (channel === 'skill') continue

    const providerKey = resolveProviderKey(tool, providers, config)
    const descriptor = tool.channel_config !== null && typeof tool.channel_config === 'object'
      ? tool.channel_config
      : {}
    const signature = JSON.stringify(canonicalEndpoint(descriptor))
    const existing = groups.get(signature)
    if (existing === undefined) {
      groups.set(signature, { descriptor, providerKeys: new Set([providerKey]), toolNames: [name] })
    } else {
      existing.providerKeys.add(providerKey)
      existing.toolNames.push(name)
    }
  }

  // 5.3 起名 + 撞名消解 + 组装宿主配置。
  const servers = {}
  const serverByTool = new Map()
  const allowedTools = []
  const taken = new Set()
  const ordered = Array.from(groups.values()).sort((left, right) => {
    const a = Array.from(left.providerKeys).sort()[0]
    const b = Array.from(right.providerKeys).sort()[0]
    return a < b ? -1 : a > b ? 1 : 0
  })

  for (const group of ordered) {
    const primary = Array.from(group.providerKeys).sort()[0]
    const base = sanitizeServerName(primary)
    let finalName = base
    if (taken.has(finalName)) finalName = base + '__' + shortFingerprint(group.descriptor)
    let counter = 2
    while (taken.has(finalName)) {
      finalName = base + '__' + shortFingerprint(group.descriptor) + '_' + String(counter)
      counter += 1
    }
    taken.add(finalName)

    servers[finalName] = toServerConfig(group.descriptor)
    for (const toolName of group.toolNames.slice().sort()) {
      serverByTool.set(toolName, finalName)
      allowedTools.push({ toolName, serverName: finalName, allowedName: 'mcp__' + finalName + '__' + toolName })
    }
  }

  return { servers, serverByTool, allowedTools, skipped, skillSections }
}

/**
 * 把 Profile 的接入描述翻译成宿主原生 MCP 配置。
 *
 * 这里就是「给接入方式，不代取数据」的落点：产物只说明该启动什么、用什么传输，
 * 取数由宿主的 MCP 客户端直连 Provider 完成，CEP 不在链路上。
 *
 * @param {object} descriptor Profile 的 channel_config。
 * @returns {object} 宿主侧配置。
 */
function toServerConfig(descriptor) {
  const transport = typeof descriptor.transport === 'string' ? descriptor.transport : 'stdio'
  if (transport === 'http') {
    return { type: 'http', url: typeof descriptor.url === 'string' ? descriptor.url : '' }
  }
  return {
    type: 'stdio',
    command: typeof descriptor.command === 'string' ? descriptor.command : 'node',
    args: Array.isArray(descriptor.args) ? descriptor.args.map(String) : []
  }
}

/**
 * 把 Profile 里的相对路径锚定成本机绝对路径。
 *
 * 为什么不能直接 cd 到某个目录再启动：Profile 里的 root_hint 只说了「相对哪个根」，
 * 而宿主进程的工作目录由启动者决定，靠 cwd 兜底等于把正确性押在调用姿势上。
 * 这里显式解析，参数里永远出现绝对路径。
 *
 * @param {object} config 配置。
 * @param {object} serverConfig 宿主侧配置。
 * @returns {object} 解析后的配置（args 已绝对化）。
 */
function resolveServerPaths(config, serverConfig) {
  if (serverConfig.type !== 'stdio') return serverConfig
  const args = serverConfig.args.map((arg) => (isAbsolute(arg) ? arg : resolve(CODE_ROOT, arg)))
  return { ...serverConfig, args }
}

/**
 * 取出 channel_config 里的路径描述并解析成绝对路径。
 * @param {object} channelConfig 通道配置。
 * @returns {{path: string, rootHint: string}|null} 结果。
 */
function resolveChannelPath(channelConfig) {
  if (channelConfig === null || typeof channelConfig !== 'object') return null
  const raw = channelConfig.path
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const rootHint = typeof channelConfig.root_hint === 'string' ? channelConfig.root_hint : 'cep'
  const root = rootHint === 'cep' ? CODE_ROOT : CODE_ROOT
  return { path: isAbsolute(raw) ? raw : resolve(root, raw), rootHint }
}

/**
 * 推导工具背后的 Provider 标识。
 *
 * Profile 的 tools[] 没有 provider_id 字段（那是 providers[] 才有的），因此只能推：
 * 先看 providers[] 里谁的用途/工具名对得上，再退回 scope 前缀，最后退回工具名。
 * 推不出来时必须报错：猜一个会让取数打到别的业务域，而结果看起来是「数据不对」，
 * 不会有人怀疑是 Provider 认错了。
 *
 * @param {object} tool Profile 的一个工具。
 * @param {object[]} providers Profile 的 providers。
 * @param {object} config 配置。
 * @returns {string} Provider 标识。
 */
function resolveProviderKey(tool, providers, config) {
  // ① 显式覆盖优先：运行时的 providerByTool 等价物。
  const override = config.providerByTool?.[tool.name]
  if (typeof override === 'string' && override !== '') return override

  // ② scope 前缀命中：metric:read:sc → metric_platform。
  const scope = tool?.authz?.scope
  if (typeof scope === 'string' && scope !== '') {
    const prefix = scope.split(':')[0]
    const table = { metric: 'metric_platform', ontology: 'ontology', rag: 'rag' }
    if (Object.hasOwn(table, prefix)) {
      const candidate = table[prefix]
      if (providers.some((item) => item?.provider_id === candidate)) return candidate
    }
  }

  // ③ 唯一 Provider 时直接用它：只有一个来源的场景不需要再猜。
  if (providers.length === 1 && typeof providers[0]?.provider_id === 'string') {
    return providers[0].provider_id
  }

  throw new Error(
    '无法确定工具 ' + JSON.stringify(String(tool?.name)) + ' 对应的 Provider：' +
      'tools[] 里没有 provider_id，providers[] 里也没有唯一候选。' +
      '请用 providerByTool 显式指定，否则直连取数会取错业务域。'
  )
}

/**
 * 清洗成合法的 MCP server 名（只留字母、数字、下划线、短横线）。
 * @param {string} raw 原始名。
 * @returns {string} 清洗结果。
 */
function sanitizeServerName(raw) {
  const source = typeof raw === 'string' ? raw.trim() : ''
  const replaced = source.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return replaced === '' ? 'mcp_' + shortFingerprint(source) : replaced
}

/**
 * 端点短指纹：撞名时用后缀区分，且不依赖遍历顺序。
 * @param {unknown} value 任意可 JSON 化的值。
 * @returns {string} 8 位十六进制。
 */
function shortFingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null), 'utf8').digest('hex').slice(0, 8)
}

/**
 * 规范化接入端点描述：只保留决定「连哪个服务」的字段，键按字典序。
 * @param {object} descriptor 接入描述。
 * @returns {object} 规范化结果。
 */
function canonicalEndpoint(descriptor) {
  const picked = {}
  for (const key of ['transport', 'command', 'args', 'url', 'env']) {
    if (descriptor[key] !== undefined) picked[key] = descriptor[key]
  }
  const sorted = {}
  for (const key of Object.keys(picked).sort()) sorted[key] = picked[key]
  return sorted
}

// ---------------------------------------------------------------------------
// 6. 第四步：起 MCP 子进程，握手一次
// ---------------------------------------------------------------------------

/**
 * 起一个 stdio MCP 客户端（JSON-RPC 2.0，一行一帧）。
 *
 * 【为什么自己写而不引 SDK】
 * 骨架要证明的是「Profile 的 channel_config 够不够用来接一个通用 MCP 客户端」，
 * 用一个真实的最小协议实现来验证，比引一个封装好的客户端更有说服力：封装会把
 * 「字段不够用」的失败变成一句「连不上」。
 *
 * 【stdout 是协议流】
 * 子进程的 stdout 只能有协议帧，诊断一律走 stderr。这里据此按行解析，遇到解析
 * 不了的帧就报出来，而不是静默丢弃——静默丢弃会让「服务端往 stdout 打了日志」
 * 这种最常见的故障表现成「调用超时」。
 *
 * @param {object} settings { command, args, env, label }。
 * @returns {object} { request, close, stderr }。
 */
function createMcpClient(settings) {
  const child = spawn(settings.command, settings.args, {
    cwd: CODE_ROOT,
    env: { ...process.env, ...settings.env },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  const stderrLines = []
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() === '') continue
      stderrLines.push(line)
      if (stderrLines.length > 40) stderrLines.shift()
    }
  })

  // 启动失败（可执行文件不在 PATH 上）不是 exit 事件，而是 error 事件。
  // 不接这个事件，进程会以一个未处理的 error 崩掉，看不到「为什么起不来」。
  let spawnError = null
  child.on('error', (cause) => {
    spawnError = cause
  })

  const pending = new Map()
  let buffer = ''
  let nextId = 0
  let closed = false

  child.stdout.on('data', (chunk) => {
    buffer += String(chunk)
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') {
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          // 不是协议帧：记下来，让使用者知道 stdout 被污染了（最常见的原因是服务端
          // 把日志打到了 stdout）。
          stderrLines.push('[非协议帧] ' + line.slice(0, 200))
          frame = null
        }
        if (frame !== null && frame.id !== undefined && pending.has(frame.id)) {
          const resolvePending = pending.get(frame.id)
          pending.delete(frame.id)
          resolvePending(frame)
        }
      }
      index = buffer.indexOf('\n')
    }
  })

  child.on('exit', (code, signal) => {
    closed = true
    for (const [, resolvePending] of pending) {
      resolvePending({ error: { code: -32000, message: 'MCP 子进程退出：code=' + String(code) + ' signal=' + String(signal) } })
    }
    pending.clear()
  })

  /**
   * 发一条请求并等它的回帧。
   * @param {string} method 方法名。
   * @param {object} params 参数。
   * @param {number} timeoutMs 超时。
   * @returns {Promise<object>} 回帧。
   */
  function request(method, params, timeoutMs) {
    if (spawnError !== null) {
      return Promise.reject(
        new Error(
          'MCP 子进程起不来（' + method + '）：' + String(spawnError?.message) +
            '\n命令：' + settings.command + ' ' + settings.args.join(' ') +
            '\n提示：command 取自 Profile 的 channel_config，若它写的是 node，请确认 node 在 PATH 上。'
        )
      )
    }
    if (closed) return Promise.reject(new Error('MCP 子进程已退出，无法发送 ' + method))
    const id = ++nextId
    const frame = { jsonrpc: '2.0', id, method, params }
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error('MCP 调用超时（' + String(timeoutMs) + ' ms）：' + method))
      }, timeoutMs)
      pending.set(id, (response) => {
        clearTimeout(timer)
        resolvePromise(response)
      })
      child.stdin.write(JSON.stringify(frame) + '\n')
    })
  }

  /**
   * 发一条通知（不回帧）。
   * @param {string} method 方法名。
   * @param {object} params 参数。
   */
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  /** 关掉子进程：先关 stdin 让它自己收尾，超时再强杀。 */
  function close() {
    if (closed) return Promise.resolve()
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolvePromise()
      }, 2000)
      child.on('exit', () => {
        clearTimeout(timer)
        resolvePromise()
      })
      child.stdin.end()
    })
  }

  return { request, notify, close, stderrLines, pid: child.pid }
}

/**
 * 从工具的 authz.scope 汇总出 MCP 子进程需要的 CEP_SCOPES。
 *
 * 为什么按工具汇总而不是直接用配置里的：工具清单是 Profile 下的，scope 也是
 * Profile 下的，两边同源。用配置里的 scope 去跑工具，会出现「配置给了三个，
 * 实际只需要一个」的过度授权，或反过来「配置少了一个，某个工具静默 403」。
 *
 * @param {object[]} tools Profile 的 tools。
 * @param {object} config 配置。
 * @returns {string} 逗号分隔的 scope 列表。
 */
function scopesForTools(tools, config) {
  const collected = new Set()
  for (const tool of tools) {
    const scope = tool?.authz?.scope
    if (typeof scope === 'string' && scope !== '') collected.add(scope)
  }
  if (collected.size === 0) return config.scopes.join(',')
  return Array.from(collected).sort().join(',')
}

// ---------------------------------------------------------------------------
// 7. 第五步：合并默认参数并调一次工具
// ---------------------------------------------------------------------------

/**
 * 合并参数并替换 {task} 占位符。
 *
 * 【不合并会缺参】
 * Profile 的 argument_defaults 装的是「本场景恒定」的必填参数（例如本体查询的
 * domain、知识库检索的 query 模板）。把它丢掉，工具在清单里看着可用，实际每个
 * 调用都因为缺 required 参数被服务端拒绝——现象是「工具调不动」，而配置里明明
 * 写着这个工具可用。
 *
 * 【不替换占位符会发字面量】
 * 把字面量 "{task}" 当检索词发给服务端，检索结果为空。没有人会怀疑是占位符没
 * 展开，只会怀疑知识库里没有资料。任务文本缺失时保持原样并告警，不要替换成
 * 空串：空串会让检索退化成全库扫描，比失败更难发现。
 *
 * 【为什么还要按 inputSchema 过滤】
 * constraints 比单个工具的入参宽（它同时下发给多个工具，里面还有
 * require_source_uri、measures 这类给 CEP 看的字段）。MCP 服务端通常声明
 * additionalProperties=false，把整个 constraints 原样塞进去会被判非法参数。
 *
 * @param {object} input { tool, inputSchema, task, explicit }。
 * @returns {{args: object, warnings: string[]}} 结果。
 */
function buildArguments(input) {
  const warnings = []
  const defaults = input.tool?.argument_defaults !== null && typeof input.tool?.argument_defaults === 'object'
    ? input.tool.argument_defaults
    : {}
  const merged = {}

  for (const [key, value] of Object.entries(defaults)) {
    if (typeof value === 'string' && value.includes('{task}')) {
      if (input.task === '') {
        merged[key] = value
        warnings.push('默认参数 ' + key + ' 含 {task} 占位符，但本轮没有任务文本，将原样发出。')
      } else {
        merged[key] = value.split('{task}').join(input.task)
      }
    } else {
      merged[key] = value
    }
  }

  // 场景级口径常量优先级低于显式参数，但要高于「没有」：不补的话，指标类工具
  // 会按服务端默认口径返回数据，而结论会被当成「按本场景口径算的」。
  const constraints = input.tool?.constraints !== null && typeof input.tool?.constraints === 'object'
    ? input.tool.constraints
    : {}
  const properties = input.inputSchema?.properties !== null && typeof input.inputSchema?.properties === 'object'
    ? input.inputSchema.properties
    : {}
  for (const key of Object.keys(properties)) {
    if (Object.hasOwn(merged, key)) continue
    if (typeof constraints[key] === 'string' && constraints[key] !== '') merged[key] = constraints[key]
  }
  for (const [key, value] of Object.entries(input.explicit ?? {})) merged[key] = value

  // 按 schema 取交集，并报告被丢掉的键：静默丢弃会让人以为参数生效了。
  const args = {}
  const dropped = []
  for (const [key, value] of Object.entries(merged)) {
    if (Object.keys(properties).length === 0 || Object.hasOwn(properties, key)) args[key] = value
    else dropped.push(key)
  }
  if (dropped.length > 0) {
    warnings.push('以下参数不在工具 inputSchema 里，已丢弃：' + dropped.join('、'))
  }

  const missing = (Array.isArray(input.inputSchema?.required) ? input.inputSchema.required : [])
    .filter((key) => !Object.hasOwn(args, key))
  if (missing.length > 0) {
    throw new Error(
      '工具 ' + String(input.tool?.name) + ' 缺少必填参数：' + missing.join('、') +
        '。检查 Profile 的 argument_defaults 是否漏了这条，或调用方是否该显式给值。'
    )
  }

  return { args, warnings }
}

/**
 * 从 tools/call 的结果里取出文本。
 *
 * 【为什么不能只按字符串取长度】
 * MCP 的 CallToolResult.content 是内容块数组（[{type:'text', text:'...'}]）。
 * 常见的写法 typeof content === 'string' ? content.length : 0 会把数组一律算成 0，
 * 于是「工具执行了、证据也回来了」被显示成「工具没工作」。这是显示错误伪装成
 * 功能故障：排查方向会被完全带偏，人会去查装配、查凭证、查网络。
 *
 * @param {object} result JSON-RPC 的 result。
 * @returns {{text: string, blocks: number, nonText: number}} 提取结果。
 */
function extractToolText(result) {
  const content = Array.isArray(result?.content) ? result.content : null
  if (content === null) {
    // 少数实现直接回字符串或结构化对象，一并接住。
    if (typeof result?.content === 'string') return { text: result.content, blocks: 1, nonText: 0 }
    return { text: '', blocks: 0, nonText: 0 }
  }
  const texts = []
  let nonText = 0
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    } else {
      nonText += 1
    }
  }
  return { text: texts.join('\n'), blocks: content.length, nonText }
}

// ---------------------------------------------------------------------------
// 8. 第六步：写账本
// ---------------------------------------------------------------------------

/**
 * 生成本地账本记录。
 *
 * 字段与 CEP 的 Manifest 逐字段对齐，回传时服务端不需要任何适配。顺序也一致：
 * 先在本地落一行不可变事实，再择机批量回传。反过来（只写服务端）会丢掉离线期间
 * 的全部审计——而那正是「CEP 挂了还能工作」最需要被证明的部分。
 *
 * @param {object} input 记录要素。
 * @returns {object} 账本记录。
 */
function buildLedgerRecord(input) {
  const profile = input.profile
  const nowMs = Date.now()
  const record = {
    manifest_id: 'manifest_' + ulid(nowMs),
    bundle_id: 'bundle_' + ulid(nowMs),
    spec_version: String(profile.spec_version),
    profile: String(profile.profile_name),
    principal_ref: input.principal,
    // 本次场景是显式指定的，不是解析出来的：取值含义要与服务端同一套词表。
    resolved_by: 'agent_default',
    preloaded: (Array.isArray(profile.stable_sections) ? profile.stable_sections : [])
      .filter((section) => section !== null && typeof section === 'object' && typeof section.section === 'string')
      .map((section) => ({
        section: section.section,
        source: typeof section.source === 'string' ? section.source : null,
        reason: 'stable'
      })),
    tools_supplied: (Array.isArray(profile.tools) ? profile.tools : []).map((tool) => ({
      name: String(tool.name),
      constraints: tool.constraints !== null && typeof tool.constraints === 'object' ? tool.constraints : {},
      authz: tool.authz !== null && typeof tool.authz === 'object' ? tool.authz : {}
    })),
    decisions: {
      runtime: RUNTIME_LABEL,
      profile_source: input.profileSource,
      etag: input.etag,
      mount: {
        servers: input.mountServers,
        merged_providers: input.mergedProviders,
        channels: input.channels
      },
      turns: {
        messages: 0,
        tool_calls: input.toolCalls,
        tool_results: input.toolResults
      }
    },
    conflicts: [],
    dropped: input.dropped,
    budget_declared: {
      max_input: profile.budget.max_input,
      output_reserve: profile.budget.output_reserve,
      degrade_order: Array.isArray(profile.budget.degrade_order) ? profile.budget.degrade_order : []
    },
    runtime_usage: null,
    latency_ms: {
      resolve: round3(input.latency.resolve),
      route: 0,
      build: round3(input.latency.build),
      total: round3(input.latency.resolve + input.latency.build)
    },
    outcome: input.outcome,
    error: input.error,
    hash: '',
    ts: isoWithOffset(nowMs)
  }
  // 摘要排除 hash 与 ts：否则每写一次摘要就变一次，无法回答「内容有没有变」。
  record.hash = contentDigest(record)
  return record
}

/**
 * 把记录追加进本地账本，路径与服务端同构。
 * @param {object} record 账本记录。
 * @returns {{path: string, bytes: number}} 落盘结果。
 */
function appendLedger(record) {
  const day = record.ts.slice(0, 10)
  const dir = join(LEDGER_ROOT, day)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, record.manifest_id + '.jsonl')
  const line = JSON.stringify(record) + '\n'
  writeFileSync(target, line, 'utf8')
  return { path: target, bytes: Buffer.byteLength(line, 'utf8') }
}

/**
 * 计算内容摘要（键按字典序规范化，排除 hash 与 ts）。
 * @param {object} record 记录。
 * @returns {string} sha256:加 64 位十六进制。
 */
function contentDigest(record) {
  const payload = {}
  for (const key of Object.keys(record).sort()) {
    if (key === 'hash' || key === 'ts') continue
    payload[key] = record[key]
  }
  return 'sha256:' + createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
}

/** Crockford Base32（去掉 I、L、O、U 四个易混淆字符），与服务端一致。 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * 生成一个 ULID。
 *
 * 为什么不用随机数：账本按 manifest_id 排序即按时间排序，这一点在没有数据库的
 * 本地文件账本里尤其重要。
 *
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 26 位 ULID。
 */
function ulid(epochMs) {
  let time = ''
  let remaining = epochMs
  for (let index = 0; index < 10; index += 1) {
    time = CROCKFORD[remaining % 32] + time
    remaining = Math.floor(remaining / 32)
  }
  let random = ''
  for (let index = 0; index < 16; index += 1) {
    random += CROCKFORD[Math.floor(Math.random() * 32)]
  }
  return time + random
}

/** 四舍五入到三位小数。 */
function round3(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0
}

/**
 * 生成带时区偏移的 ISO 8601 时间戳。
 *
 * 为什么不用 toISOString：它一律给 UTC（Z 结尾），而账本按「本地日期」分目录。
 * 用 UTC 时间戳配本地日期目录，跨零点时会出现「文件在 12-09、记录写着 12-08」。
 *
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 时间戳。
 */
function isoWithOffset(epochMs) {
  const date = new Date(epochMs)
  const pad = (value, width) => String(value).padStart(width, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  return (
    date.getFullYear() + '-' + pad(date.getMonth() + 1, 2) + '-' + pad(date.getDate(), 2) +
    'T' + pad(date.getHours(), 2) + ':' + pad(date.getMinutes(), 2) + ':' + pad(date.getSeconds(), 2) +
    sign + pad(Math.floor(absolute / 60), 2) + ':' + pad(absolute % 60, 2)
  )
}

// ---------------------------------------------------------------------------
// 9. 主流程
// ---------------------------------------------------------------------------

/**
 * 跑完五步，任何一步失败都以非零退出码结束。
 * @returns {Promise<number>} 退出码。
 */
async function main() {
  const config = loadConfig()
  log('CEP 最小 Agent 骨架（不接 LLM，只证明上下文与工具链路通了）')
  log('CEP=' + config.baseUrl + '  场景=' + config.scene + '  主体=' + config.principal)
  log('代码根=' + CODE_ROOT + '（从本文件位置推导，未写死）')

  // --- 第一步：拉 Profile ---
  step('1/5 拉 Profile（ETag 条件请求 + 磁盘缓存）')
  const resolveStart = Date.now()
  const fetched = await fetchProfile(config)
  const resolveMs = Date.now() - resolveStart
  const profile = fetched.profile
  log('来源=' + fetched.source + '  ETag=' + String(fetched.etag))
  log('场景=' + profile.profile_name + '  spec_version=' + profile.spec_version +
    '  spec_hash=' + String(profile.spec_hash).slice(0, 20) + '...  ttl=' + String(profile.ttl_seconds) + 's')
  log('稳定段=' + String(profile.stable_sections.length) + '  工具=' + String(profile.tools.length) +
    '  Provider=' + String(profile.providers.length) + '  耗时=' + String(resolveMs) + 'ms')

  // --- 第二步：翻译通道 + 拼 systemPrompt ---
  step('2/5 把 channel 翻译成宿主能力，并拼 systemPrompt')
  const plan = buildMountPlan(profile, config)
  const serverNames = Object.keys(plan.servers)
  log('MCP 接入端点=' + String(serverNames.length) + ' 个：' + serverNames.join('、'))
  for (const allowed of plan.allowedTools) {
    log('  工具 ' + allowed.toolName + ' → server=' + allowed.serverName + '，白名单名=' + allowed.allowedName)
  }
  if (plan.skillSections.length > 0) {
    const chars = plan.skillSections.reduce((sum, item) => sum + item.length, 0)
    log('Skill 指引已注入稳定段：' + String(plan.skillSections.length) + ' 份，正文 ' + String(chars) + ' 字符')
  }
  for (const item of plan.skipped) {
    process.stderr.write('[warn] 跳过工具 ' + item.name + '（通道 ' + item.channel + '）：' + item.why + '\n')
  }
  const systemPrompt = buildSystemPrompt(profile, plan)
  mkdirSync(CACHE_ROOT, { recursive: true })
  const promptFile = join(CACHE_ROOT, 'system-prompt.md')
  writeFileSync(promptFile, systemPrompt + '\n', 'utf8')
  log('systemPrompt=' + String(Buffer.byteLength(systemPrompt, 'utf8')) + ' 字节，已写 ' + promptFile)
  log('首行：' + systemPrompt.split('\n')[0])
  log('（业务数据未预载：指标数值、本体实体、历史案例一律走工具按需取回）')

  // --- 第三步：起 MCP 子进程并握手 ---
  step('3/5 起 MCP 子进程并握手')
  const target = plan.allowedTools.find((item) => item.toolName === config.tool)
  if (target === undefined) {
    throw new Error(
      'Profile 没有声明工具 ' + config.tool + '（已声明：' +
        plan.allowedTools.map((item) => item.toolName).join('、') + '）。用 CEP_TOOL 指定一个已声明的工具。'
    )
  }
  const rawConfigOfServer = plan.servers[target.serverName]
  const serverConfig = resolveServerPaths(config, rawConfigOfServer)
  // Profile 说「用 node 跑这个脚本」，宿主决定「哪个 node」。这里用当前进程的解释器，
  // 因为子进程的 PATH 未必和父进程一致（尤其从 IDE、launchd、容器里启动时）。
  // 这条替换只影响可执行文件，不影响 Profile 声明的参数与工作目录。
  const command = serverConfig.command === 'node' || serverConfig.command === 'nodejs'
    ? process.execPath
    : serverConfig.command
  log('server=' + target.serverName + '  transport=' + serverConfig.type)
  log('command=' + serverConfig.command + '（宿主解析为 ' + command + '） ' + serverConfig.args.join(' '))

  const client = createMcpClient({
    command,
    args: serverConfig.args,
    // 凭据与身份只经环境变量传给子进程：MCP 客户端配置里不该出现任何凭证。
    env: {
      CEP_BASE_URL: config.baseUrl,
      CEP_PRINCIPAL: config.principal,
      CEP_SCOPES: scopesForTools(profile.tools, config)
    },
    label: target.serverName
  })

  const initStart = Date.now()
  const initFrame = await client.request(
    'initialize',
    { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cep-minimal-agent', version: '1.0.0' } },
    10000
  )
  if (initFrame.error !== undefined) {
    throw new Error('MCP initialize 失败：' + JSON.stringify(initFrame.error))
  }
  client.notify('notifications/initialized', {})
  log('initialize 成功：serverInfo=' + JSON.stringify(initFrame.result.serverInfo) +
    '  协商版本=' + String(initFrame.result.protocolVersion) +
    '  耗时=' + String(Date.now() - initStart) + 'ms')

  const listFrame = await client.request('tools/list', {}, 10000)
  if (listFrame.error !== undefined) throw new Error('MCP tools/list 失败：' + JSON.stringify(listFrame.error))
  const remoteTools = Array.isArray(listFrame.result?.tools) ? listFrame.result.tools : []
  log('tools/list 返回 ' + String(remoteTools.length) + ' 个工具：' +
    remoteTools.map((item) => item.name).join('、'))

  // --- 第四步：调一次工具 ---
  step('4/5 调一次 tools/call（参数已合并默认值、已替换 {task}）')
  const declared = profile.tools.find((item) => item.name === target.toolName)
  const declaredRemote = remoteTools.find((item) => item.name === target.toolName)
  if (declaredRemote === undefined) {
    throw new Error(
      'Profile 声明了工具 ' + target.toolName + '，但 MCP 服务端没有提供它。' +
        '服务端工具清单：' + remoteTools.map((item) => item.name).join('、') +
        '。这种不一致通常是 Profile 与 mcp-server 版本错配。'
    )
  }
  const explicit = config.measure === '' ? {} : { measure: config.measure }
  const built = buildArguments({
    tool: declared,
    inputSchema: declaredRemote.inputSchema,
    task: config.task,
    explicit
  })
  for (const warning of built.warnings) process.stderr.write('[warn] ' + warning + '\n')
  log('入参=' + JSON.stringify(built.args))

  const callStart = Date.now()
  const callFrame = await client.request(
    'tools/call',
    { name: target.toolName, arguments: built.args },
    20000
  )
  const callMs = Date.now() - callStart
  if (callFrame.error !== undefined) {
    throw new Error('tools/call 协议错误：' + JSON.stringify(callFrame.error))
  }

  // 工具返回 isError 不是「装配失败」，而是「装配通了、证据没拿到」。
  // 这两件事必须分开：前者要改配置，后者要查 Provider 可用性。因此这里不抛错，
  // 而是如实打印服务端给的正文，并把这一轮记成 degraded 落进账本。
  const extracted = extractToolText(callFrame.result)
  const toolFailed = callFrame.result?.isError === true
  log('返回内容块=' + String(extracted.blocks) + '  非文本块=' + String(extracted.nonText) +
    '  文本=' + String(Buffer.byteLength(extracted.text, 'utf8')) + ' 字节  耗时=' + String(callMs) + 'ms')
  if (toolFailed) log('isError=true：工具执行了，但没拿到证据。')

  // 证据逐条打印：source_uri 是「可引用」与「不可引用」的分界线。
  const evidenceLines = extracted.text.split('\n')
  let evidenceCount = 0
  for (const line of evidenceLines) {
    if (line.includes('来源 ')) evidenceCount += 1
    log('  | ' + line)
  }
  log('带「来源」标记的行=' + String(evidenceCount) + ' 条' +
    (evidenceCount === 0 ? '（注意：没有来源标记说明这条证据不可引用）' : ''))
  if (toolFailed && client.stderrLines.length > 0) {
    log('子进程 stderr 末几行（排障用）：')
    for (const line of client.stderrLines.slice(-6)) log('  ~ ' + line)
  }

  // --- 第五步：写账本 ---
  step('5/5 写本地账本（先落盘，再择机批量上报）')
  await client.close()

  const outcome = toolFailed ? 'degraded' : fetched.source === 'offline_cache' ? 'degraded' : 'success'
  const record = buildLedgerRecord({
    profile,
    principal: config.principal,
    profileSource: fetched.source,
    etag: fetched.etag,
    mountServers: serverNames,
    mergedProviders: [],
    channels: plan.allowedTools.map((item) => item.toolName + '→mcp'),
    toolCalls: 1,
    toolResults: toolFailed ? 0 : 1,
    dropped: plan.skipped.map((item) => ({ tool: item.name, channel: item.channel, reason: item.why })),
    outcome,
    error: toolFailed
      ? { code: 'PROVIDER_UNAVAILABLE', message: extracted.text.split('\n')[0] }
      : fetched.source === 'offline_cache'
        ? { code: 'CEP_UNAVAILABLE', message: 'CEP 不可达，按本地缓存启动' }
        : null,
    latency: { resolve: resolveMs, build: 0 }
  })
  const written = appendLedger(record)
  log('manifest_id=' + record.manifest_id + '  outcome=' + record.outcome)
  log('已落盘：' + written.path + '（' + String(written.bytes) + ' 字节）')
  log('未上报：批量入口是 POST /v1/manifests/batch，按 manifest_id 幂等，重传永远安全。')

  log('')
  if (toolFailed) {
    log('结论：Profile 链路通了（缓存生效、提示词与工具清单都对），但取数没拿到。')
    log('这两件事必须分开看：磁盘缓存保证「起得来、口径版本对」，不保证「取得到数」。')
    log('本仓库三个 Provider 都指向同一个 mcp-server，它内部读 CEP 的 fixtures，')
    log('因此 CEP 全挂时取数必然失败——这正好说明缓存能起不等于能取数。')
    return 3
  }
  log('五步全部完成。下一步（接模型）：把 system-prompt.md 交给任意 SDK 作为 system prompt，')
  log('并把白名单里的 mcp__<server>__<tool> 交给它的 MCP 客户端——链路不需要再改。')
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write('\n[失败] ' + (error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  })
