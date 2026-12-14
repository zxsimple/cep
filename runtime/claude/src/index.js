/**
 * 公开入口（index）：本运行时对外的唯一门面。
 *
 * 本包是一个基于 Claude Agent SDK 的 CEP Agent 运行时薄适配器，只做三件事：
 *   1. 从 CEP 取一次场景 Profile（可缓存、可离线），此后自持执行，不再逐轮回源；
 *   2. 把接入计划翻译成宿主形态：MCP server 描述交给 SDK 自己挂载，systemPrompt 交给
 *      query()，白名单与拒绝清单交给四层权限选项；
 *   3. 用 SDK 的 query() 跑一轮，把消息摘要化、把事实写进本地账本、把失败分成
 *      「环境不足」与「运行错误」两类。
 *
 * 宿主无关的逻辑（Profile 拉取与缓存、接入计划编译、参数合并与过滤、白名单、账本记录
 * 构造、Skill 正文装载、解耦自检）全部在 sdk/cep-sdk-ts 里，实现只有一份。本包保留的是宿主
 * 接线与宿主形状；这里若重新实现了一遍核心语义，那就是应该回收的代码。
 *
 * 与 runtime/（DSH 宿主）共用同一份 Profile 契约、同一套账本字段与同一个 SDK，但宿主
 * 不同（它在 DSH 内核里，本包在 Claude Agent SDK 的 CLI 子进程之上）。刻意不互相
 * import：一套装不上不能把另一套带崩。
 *
 * 安全边界的一句话版本：只放 Profile 声明的工具，默认拒绝 Bash、Read、Write 等宿主
 * 自带能力。一个只读业务分析运行时不该有 shell。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

export {
  assertProfile,
  CepApiError,
  CepUnavailableError,
  createProfileClient,
  PROFILE_CACHE_SCHEMA,
  ProfileSchemaError,
  ProfileUnavailableError,
  SUPPORTED_PROFILE_SCHEMA_VERSIONS
} from './profile-client.js'

export { buildSystemPrompt, buildToolPolicySection, composeSystemPrompt } from './system-prompt.js'

export {
  buildMountPlan,
  buildPermissionOptions,
  DEFAULT_DENIED_TOOLS,
  endpointSignature,
  findMissingAssets,
  KNOWN_CHANNELS,
  MountConfigError,
  sanitizeServerName,
  toServerConfig
} from './mcp-mount.js'

export { buildManifestRecord, contentDigest, createManifestLedger, OUTCOMES } from './manifest-ledger.js'

// 场景解析的会话侧封装：判定语义在 SDK（sdk/cep-sdk-ts 的 scene 模块），这里只导出带记忆的
// 那一层。三个宿主共用同一份确定性规则，「命中即采用、零命中沿用上一次」才不会各写一遍。
export { createSceneTracker } from './scene-tracker.js'

export {
  classifyTurnFailure,
  createClaudeRuntime,
  describeRemedy,
  ENVIRONMENT_ERROR_CODES,
  EnvironmentInsufficientError,
  RUNTIME_LABEL,
  RuntimeError,
  RuntimeFailure,
  summarizeMessage
} from './runtime.js'

export { CODE_ROOT, isoWithOffset, resolveClaudeHome, ROOT_HINTS, RUNTIME_ROOT } from './paths.js'

// SDK 的再导出：宿主无关的能力对外仍然可用（只追加，不减）。这样「换了宿主也还是同一套
// 核心」对使用者可见，而不是藏在适配器内部。
export {
  buildAllowlist,
  checkDecoupled,
  intentRulesOf,
  matchIntent,
  normalizeIntentRules,
  resolveScene,
  extractToolResultText,
  filterArguments,
  isToolAllowed,
  loadSkillBodies,
  mergeToolArguments,
  stripDeclarativeKeys,
  toolArgumentView
} from './sdk.js'
