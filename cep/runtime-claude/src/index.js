/**
 * 公开入口（index）：本运行时对外的唯一门面。
 *
 * 【本包是什么】
 * 一个基于 Claude Agent SDK 的 CEP Agent 运行时。它做三件事：
 *   1. 从 CEP 取一次场景 Profile（可缓存、可离线），此后自持执行，不再逐轮回源；
 *   2. 把 Profile 里的 channel_config 翻译成宿主原生接入方式——MCP server 描述
 *      交给 SDK 自己挂载，Skill 路径与 CLI 命令就地解析成绝对路径交给宿主；
 *   3. 用 SDK 的 query() 跑一轮，把消息摘要化、把事实写进本地账本、把失败分成
 *      「环境不足」与「运行错误」两类。
 *
 * 【与 runtime/（DSH 宿主那套）的关系】
 * 两者共用同一份 Profile 契约与同一套账本字段，但实现完全独立：
 *   · 宿主不同：runtime/ 跑在 DeepSeek Harness 内核里，本包跑在 Claude Agent SDK
 *     的 CLI 子进程之上；
 *   · 工具接入方式相同：都把 Profile 的 channel_config 当「怎么接」的说明，
 *     用宿主自己的 MCP 客户端直连 Provider，都不代取数据；
 *   · 刻意不互相 import：一套装不上不能把另一套带崩，是本仓库反复强调的隔离要求。
 *
 * 【安全边界的一句话版本】
 * 只放 Profile 声明的工具，默认拒绝 Bash、Read、Write 等宿主自带能力。
 * 一个只读业务分析运行时不该有 shell。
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

export {
  buildToolPolicySection,
  buildSystemPrompt,
  composeSystemPrompt
} from './system-prompt.js'

export {
  buildMountPlan,
  buildPermissionOptions,
  DEFAULT_DENIED_TOOLS,
  endpointSignature,
  findMissingAssets,
  KNOWN_CHANNELS,
  MCP_TRANSPORTS,
  MountConfigError,
  sanitizeServerName,
  toServerConfig
} from './mcp-mount.js'

export {
  buildManifestRecord,
  contentDigest,
  createManifestLedger,
  OUTCOMES,
  RESOLVED_BY
} from './manifest-ledger.js'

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

export {
  CODE_ROOT,
  describeDuration,
  isoWithOffset,
  resolveChannelPath,
  resolveClaudeHome,
  ROOT_HINTS,
  RUNTIME_ROOT
} from './paths.js'
