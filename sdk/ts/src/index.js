/**
 * 门面（index）：SDK 的公开入口，7 个核心函数、3 个适配器助手加通道执行器。
 *
 * 【为什么有门面】
 * 宿主适配器只应该 import 这一个文件。核心结构的模块划分（提示词、接入计划、参数、
 * 台账、自检）是给维护者看的，不是给适配器看的：适配器依赖的模块越多，越容易被
 * 内部重构撞碎。门面是唯一稳定的名字空间。
 *
 * 【契约七个函数】
 *   fetchProfile        拉取 Profile（网络与缓存）
 *   buildMountPlan      编译接入计划（纯函数）
 *   mergeToolArguments  合并默认参数并替换 {task}
 *   filterArguments     按 inputSchema 过滤参数
 *   buildAllowlist      从计划里取白名单
 *   buildLedgerRecord   构造账本记录
 *   checkDecoupled      解耦自检
 *
 * 【附加导出为什么存在】
 *   通道执行器（MCP 与 CLI）是 SDK 的一部分：Profile 下发的是接入方式，必须有人真的
 *     把子进程拉起来，这件事与宿主无关。
 *   loadSkillBodies 是 DECISIONS D1 指定的注入辅助：读正文有 IO，不进纯函数。
 *   canonicalJson 与 contentDigest 是两个宿主对齐摘要的唯一算法，必须公开，
 *     否则第三方重写一遍就会漂移。
 *   适配器助手（isToolAllowed / toolArgumentView / extractToolResultText）是三个宿主
 *     各自写错过一遍的宿主无关逻辑：放进 SDK 是唯一能让「接第四个宿主」不再重写第四遍
 *     的办法。它们不进七个核心函数，因为核心函数只描述 CEP 契约本身。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

/**
 * @typedef {Object} Profile CEP 下发的场景配置（字段细节见 mount-plan.schema.json 的同级说明）。
 * @property {number} schema_version 本运行时只认 1。
 * @property {string} profile_name 场景名。
 * @property {string} spec_version 口径版本。
 * @property {string} spec_hash 内容摘要（形如 sha256:加 64 位十六进制）。
 * @property {Array<{section?: string, content?: string, source?: string}>} stable_sections 稳定段。
 * @property {object[]} tools 工具声明。
 * @property {object[]} providers Provider 声明。
 * @property {{max_input: number, output_reserve: number, degrade_order?: string[]}} budget 预算。
 * @property {string|null} debug_fetch_endpoint http 调试通道地址。
 */

/**
 * @typedef {Object} MountPlan 宿主无关的接入计划（13 个字段）。
 * @property {string} profileName 场景名。
 * @property {string} specVersion 口径版本。
 * @property {string} specHash 内容摘要。
 * @property {string} systemPrompt 拼好的 system prompt 全文。
 * @property {Array<{section: string, content: string, source?: string}>} stableSections 保留分段结构的稳定段。
 * @property {Object<string, object>} mcpServers 按接入端点聚合的 MCP 条目。
 * @property {string[]} allowedTools 白名单（只含 mcp__server__tool 形态）。
 * @property {Array<{name: string, path: string, providerKey: string}>} skills 只注入正文的能力。
 * @property {Array<{name: string, providerKey: string, command: string, argsTemplate: string}>} cliTools 命令行能力。
 * @property {Object<string, object>} toolArguments 场景恒定的默认参数（保留字面量 {task}）。
 * @property {string[]} deniedTools 必须显式拒绝的宿主自带工具。
 * @property {string[]} warnings 不阻断但必须让人看见的情况。
 * @property {string|null} debugEndpoint http 调试通道地址。
 */

export { fetchProfile, readCachedProfile, writeCachedProfile, profileCachePath, validateProfile } from './profile-client.js'
export { SUPPORTED_PROFILE_SCHEMA_VERSIONS, PROFILE_CACHE_SCHEMA } from './profile-client.js'

export {
  buildMountPlan,
  buildAllowlist,
  sanitizeServerName,
  endpointSignature,
  normalizeMcpServer,
  resolveProviderKey,
  mergeProviderEnv,
  assignServerNames,
  resolveMissingChannel,
  isMcpToolName,
  DEFAULT_DENIED_TOOLS,
  RECOGNIZED_CHANNELS
} from './mount-planner.js'

export {
  buildPrompt,
  normalizeStableSections,
  renderStableSections,
  renderToolBlock,
  renderToolSection,
  TOOL_SECTION_TITLE,
  NO_TOOLS_TEXT
} from './prompt-builder.js'

export { mergeToolArguments, filterArguments, stripDeclarativeKeys, DECLARATIVE_KEYS } from './arguments.js'
// 适配器助手：每个宿主接入 CEP 时都要做的三件事（白名单闸门、参数视图、结果取文本）。
// 公开它们不是为了方便，而是为了让适配器没有理由再各写一遍。
export { isToolAllowed, toolArgumentView, extractToolResultText } from './adapter-helpers.js'
export {
  buildLedgerRecord,
  writeLedgerLine,
  postLedgerBatch,
  createLedger,
  shanghaiIso,
  OUTCOMES,
  MAX_BATCH_RECORDS
} from './ledger.js'
// 场景解析：用 Profile 下发的意图规则在本地判定场景。
// 纯函数（resolveScene 只算不记）是硬约束：会话记忆由适配器持有，否则同一份输入在
// 不同调用序下得到不同结论，契约用例与跨语言差分都无从谈起。
export {
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf,
  SceneUnresolvedError
} from './scene.js'
export { checkDecoupled, DECOUPLED_CHECK_NAMES } from './decoupled.js'
export { loadSkillBodies, stripFrontmatter } from './skill-bodies.js'
export { canonicalJson, contentDigest, fingerprint8, sha256Hex } from './canonical.js'
export {
  MountConfigError,
  ProfileSchemaError,
  ProfileUnavailableError,
  CepApiError,
  CepUnavailableError,
  ChannelError,
  McpChannelError,
  McpConfigError,
  McpTransportError,
  McpToolError,
  CliChannelError,
  CliConfigError,
  CliExecutionError,
  CliOutputError,
  CepSdkError,
  ERROR_CODES,
  isCepApiError,
  isCepUnavailableError,
  shouldFailClosed,
  classifyCepError
} from './errors.js'
export {
  createMcpChannel,
  shutdownAll,
  activeConnectionCount,
  parseEvidenceText,
  normalizeServerConfig,
  mergeEnv,
  toInternalResult as toMcpInternalResult
} from './channels/mcp.js'
export {
  createCliChannel,
  expandTemplate,
  expandArgsTemplate,
  toInternalResult as toCliInternalResult
} from './channels/cli.js'
