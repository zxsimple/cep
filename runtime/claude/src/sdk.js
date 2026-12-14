/**
 * SDK 入口（sdk）：本运行时对 sdk/cep-sdk-ts 的唯一依赖面。
 *
 * 宿主无关的逻辑（Profile 拉取、接入计划编译、参数合并与过滤、白名单、账本记录、
 * 解耦自检、Skill 正文装载）全部在 SDK 里。把 import 收在一处有两件好处：适配器依赖的
 * 模块数固定，SDK 内部重构不会同时撞碎多个适配器模块；评审时一眼能看出本运行时到底向
 * SDK 要了什么，超出这张清单的 import 就是逻辑回流的信号——那正是本轮改造要消除的东西。
 *
 * 用相对路径而不是包名：两个包在同一个仓库里且未发布到 npm，相对路径让「换机器
 * checkout 到别处」仍然成立。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

export {
  DECLARATIVE_KEYS,
  DEFAULT_DENIED_TOOLS,
  OUTCOMES,
  RECOGNIZED_CHANNELS,
  TOOL_SECTION_TITLE,
  CepApiError,
  CepUnavailableError,
  MountConfigError,
  ProfileSchemaError,
  ProfileUnavailableError,
  buildAllowlist,
  buildLedgerRecord,
  buildMountPlan,
  checkDecoupled,
  contentDigest,
  endpointSignature,
  extractToolResultText,
  fetchProfile,
  readCachedProfile,
  filterArguments,
  isCepApiError,
  isCepUnavailableError,
  isToolAllowed,
  loadSkillBodies,
  mergeToolArguments,
  normalizeMcpServer,
  normalizeStableSections,
  profileCachePath,
  renderStableSections,
  renderToolSection,
  sanitizeServerName,
  shouldFailClosed,
  stripDeclarativeKeys,
  toolArgumentView,
  validateProfile,
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf,
  writeLedgerLine
} from '../../../sdk/cep-sdk-ts/index.js'
