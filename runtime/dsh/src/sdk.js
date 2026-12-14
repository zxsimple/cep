/**
 * SDK 入口（sdk）：适配器只从这里拿宿主无关能力，换 SDK 版本只改这一个文件。
 * 【为什么只有一个入口】多处 import 会把 SDK 的内部目录结构变成对外契约：它改一次
 * 文件划分，两个 Runtime 一起红。这里只列契约点名的七个函数、通道执行器与错误类型。
 *
 * 【通道执行器为什么也在这里】Profile 下发的是接入方式本身，必须有人真的把子进程拉起来、
 * 按协议调工具。这件事与宿主无关，因此属于 SDK；适配器只把接入计划的条目交给它。
 */

export {
  fetchProfile,
  readCachedProfile,
  profileCachePath,
  buildMountPlan,
  buildAllowlist,
  mergeToolArguments,
  filterArguments,
  stripDeclarativeKeys,
  isToolAllowed,
  toolArgumentView,
  extractToolResultText,
  buildLedgerRecord,
  createLedger,
  postLedgerBatch,
  shanghaiIso,
  loadSkillBodies,
  stripFrontmatter,
  contentDigest,
  createMcpChannel,
  shutdownAll as shutdownAllMcp,
  activeConnectionCount,
  createCliChannel,
  expandTemplate,
  expandArgsTemplate,
  parseEvidenceText,
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf
} from '../../../sdk/cep-sdk-ts/index.js'

/**
 * 错误类型统一加 Sdk 前缀：本仓库 cep-client.js 与 provider.js 已有同名类，
 * 两套符号放在一处必然有人用错；用错一次的后果是 Fail-Closed 静默退化成 Fail-Open。
 */
export {
  CepApiError as SdkCepApiError,
  CepUnavailableError as SdkCepUnavailableError,
  ProfileSchemaError as SdkProfileSchemaError,
  ProfileUnavailableError as SdkProfileUnavailableError,
  MountConfigError as SdkMountConfigError,
  McpChannelError as SdkMcpChannelError,
  McpConfigError as SdkMcpConfigError,
  McpTransportError as SdkMcpTransportError,
  McpToolError as SdkMcpToolError,
  CliChannelError as SdkCliChannelError,
  CliConfigError as SdkCliConfigError,
  CliExecutionError as SdkCliExecutionError,
  CliOutputError as SdkCliOutputError,
  isCepApiError,
  isCepUnavailableError,
  shouldFailClosed,
  classifyCepError,
  SceneUnresolvedError as SdkSceneUnresolvedError
} from '../../../sdk/cep-sdk-ts/index.js'
