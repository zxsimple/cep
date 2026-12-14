/**
 * CEP 参考 Agent Runtime 的 cep-context 插件（Cordis 插件，挂 DSH 内核）。
 *
 * 【本文件只做宿主接线】Profile 拉取与缓存、通道执行、参数合并与过滤、白名单生成、
 * 账本记录构造都在 sdk-ts 里。留在本文件的是 DSH 独有的四件事：
 * ① ctx.systemPrompt.section 逐段注册（消费 MountPlan.stableSections 与 Skill 正文）；
 * ② ctx.tools.register 加 agent/created 里的 restrict（消费 MountPlan.allowedTools）；
 * ③ agent/pre-step 注入回合段（用 MountPlan 与本轮 Profile 在本地渲染，零回源）；
 * ④ 配置归一化、日志双通道、消息工厂、关停 disposer。
 * 判据很简单：这段代码换到 Claude 宿主上还成立吗？成立就该在 SDK，不成立才留这里。
 * 三件「换宿主仍成立」的消费逻辑已收进 SDK 的适配器助手：白名单判定（isToolAllowed）、
 * 默认参数视图（toolArgumentView）、结果取文本（extractToolResultText）。
 *
 * 【必须守住的架构约束】（违反即返工）
 * C1 本文件不出现任何 token 统计或估算：预算裁剪是 CEP 编译 Profile 时的职责。
 * C2 不预取业务数据。稳定段只放角色约束；回合段只放轮次模板与工具约束摘要，绝不注入
 * 任何工具片段。模型看到的业务内容，都必须能对应到一次可审计的工具调用。
 * C3 每条注入消息都带 source 归属（kind 为插件名、form 为 snapshot），否则事后无法判断
 * 某段文本由谁注入、能否追溯。
 *
 * 【两个文件级选择的原因】
 * - 不静态 import @deepseek-ai/dsh-llm：插件以 file: 链接装进 profile，真实路径在项目里，
 * Node 默认解析找不到 DSH 安装目录下的包；静态 import 会让插件在加载期
 * MODULE_NOT_FOUND，整个 profile 起不来。
 * - 工具注册在全局作用域：DSH 的 tools.restrict() 只校验「全局可限制工具名」，在 agent.ctx
 * 里注册再 restrict 同名工具会抛 unknown global tool。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { CepApiError, createCepClient, createJsonTransport } from './cep-client.js'
import { createCapabilityClient } from './capability.js'
import { createManifestLedger, newUlid } from './ledger.js'
import { ProfileSchemaError, createProfileClient, resolveCepHome } from './profile.js'
import { createProviderClient } from './provider.js'
import { CODE_ROOT, ROOT_HINTS, providerEnvOf } from './roots.js'
import { createSceneResolver } from './scene-resolver.js'
import {
  SdkCepApiError,
  SdkProfileSchemaError,
  SdkSceneUnresolvedError,
  buildMountPlan,
  createCliChannel,
  createMcpChannel,
  extractToolResultText,
  isToolAllowed,
  loadSkillBodies,
  mergeToolArguments,
  shutdownAllMcp,
  toolArgumentView,
  intentRulesOf
} from './sdk.js'

/** Cordis 插件名；同时作为所有注入消息的 source.kind（C3）。 */
export const name = 'cep-context'

/** 本插件依赖的两个服务：提示词注册表与工具注册表。 */
export const inject = ['systemPrompt', 'tools']

/** 稳定段的排序值：排在人格之后、工具说明之前。 */
const SECTION_ORDER = 1000

/** Skill 行为指引紧随稳定段之后；这个顺序被既有用例锁死。 */
const SKILL_SECTION_ORDER = SECTION_ORDER + 1

/** CEP 未连接时注册的占位段名；与稳定段同序，便于整体替换。 */
const UNAVAILABLE_SECTION = 'context:cep-unavailable'

/** 缺省场景：当前唯一已发布的场景，也即 cordis.patch.yml 的默认值。 */
export const DEFAULT_SCENE = 'timeliness-analysis'

const EMPTY_TASK = '（运行时未捕获到本轮任务原文）'

const PURPOSE_BY_TOOL = Object.freeze({
  query_metric: 'metric_definitions',
  query_ontology: 'business_semantics',
  search_kb: 'historical_cases_and_sop'
})

/** 用途的中文说明，用于回合段里的工具标签。 */
const PURPOSE_LABELS = Object.freeze({
  metric_definitions: '指标口径与度量定义',
  business_semantics: '业务语义与本体口径',
  historical_cases_and_sop: '历史案例与作业 SOP'
})

const TOOL_PARAMETERS = Object.freeze({ type: 'object', properties: {}, additionalProperties: false, required: [] })

/** CEP 工具的标准返回值 schema：一段已拼好的文本。 */
const TOOL_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: { text: { type: 'string', description: '已拼好的片段文本，每条带来源，可直接引用。' } },
  additionalProperties: false,
  required: ['text']
})

/** 每 agent 的运行时记忆：本轮任务、过期告警去重窗口、已注入 turn、当前场景。 */
const tasksByAgent = new WeakMap()
const staleWarnedByAgent = new WeakMap()
const injectedTurnsByAgent = new WeakMap()
const activeSceneByAgent = new WeakMap()

/**
 * 注册插件本体：稳定段、工具集、白名单、回合段、关停收尾。
 *
 * 顺序是有讲究的：先挂载 Profile（拿接入计划），再按计划注册段与工具，最后才装
 * 回合段监听。反过来时，一轮对话可能在「工具还没注册」时就跑起来，模型看到的是
 * 一份缺工具的清单。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {Config} config 插件配置。
 * @returns {Promise<void>} 挂载完成。
 */
export async function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const logger = createLogger(ctx)
  const cepHome = resolveCepHome(settings.cepHome)

  // 一条传输通道，三类端点共用：凭证、Provider 直读、账本批量。
  const transport = createJsonTransport({
    baseUrl: settings.cepBaseUrl,
    timeoutMs: settings.httpTimeoutMs
  })
  const profileClient = createProfileClient({
    cepBaseUrl: settings.cepBaseUrl,
    principal: settings.principal,
    scopes: settings.scopes,
    cacheDir: join(cepHome, 'profiles'),
    timeoutMs: settings.httpTimeoutMs,
    logger
  })
  const createUserMessage = await loadCreateUserMessage(logger)

  // 挂载期只拉一次 Profile。之后整场会话不再回源取配置。
  const mounted = await mountProfile(profileClient, settings, logger)
  const plan = mounted === null ? null : buildPlan(mounted.profile, settings, logger)

  // ① 稳定段：来自接入计划的分段结构；降级时注册占位段。
  if (plan === null) {
    registerUnavailableSection(ctx)
  } else {
    registerStableSections(ctx, plan, logger)
    registerSkillSections(ctx, plan, logger)
    for (const warning of plan.warnings) logger.warn(warning)
  }
  const capability = createCapabilityClient({
    transport,
    principal: settings.principal,
    scopes: settings.scopes,
    logger,
    ttlSeconds: settings.tokenTtlSeconds
  })
  const cepClient =
    settings.cepToolProxy === true
      ? createCepClient({
          baseUrl: settings.cepBaseUrl,
          principal: settings.principal,
          scopes: settings.scopes,
          timeoutMs: settings.httpTimeoutMs
        })
      : null
  const providerClient = createProviderClient({
    transport,
    capability,
    cepBaseUrl: settings.cepBaseUrl,
    scopes: settings.scopes,
    toolProxy: settings.cepToolProxy,
    cepClient,
    providerByTool: settings.providerByTool,
    channelTimeoutMs: settings.channelTimeoutMs,
    timeoutMs: settings.httpTimeoutMs,
    logger
  })
  const ledger = createManifestLedger({
    cepHome,
    transport,
    principal: settings.principal,
    logger,
    autoFlush: settings.manifestAutoFlush,
    retryDelayMs: settings.manifestRetryDelayMs,
    batchIntervalMs: settings.manifestBatchIntervalMs
  })
  // ② 工具集：全局注册一次，供 agent/created 施加白名单。
  const registered = registerCepTools(ctx, {
    plan,
    tools: mounted === null ? [] : mounted.profile.tools,
    providerClient,
    cepBaseUrl: settings.cepBaseUrl,
    channelTimeoutMs: settings.channelTimeoutMs,
    logger,
    fallbackScene: settings.scene
  })
  const allowedToolNames = registered.map((item) => item.name)

  if (allowedToolNames.length > 0) {
    ctx.on('agent/created', async ({ agent }) => {
      if (agent === undefined || agent === null || agent.ctx === undefined) return
      try {
        agent.ctx.tools.restrict({ allow: allowedToolNames })
        logger.info('已为 agent 施加 CEP 工具白名单：' + allowedToolNames.join(', '))
      } catch (error) {
        // 白名单没生效不该让 agent 创建失败，但必须留痕：这是可审计性缺口。
        logger.warn('施加 CEP 工具白名单失败，本 agent 将保留全部原生工具：' + describeError(error))
      }
    })
  } else {
    logger.warn('本次没有可注册的 CEP 工具，未施加工具白名单；原生工具保持可用。')
  }
  // 装配结论必须能被运维与冒烟脚本看见。
  logger.notice(
    '已按 Profile 挂载：场景=' + settings.scene +
      '，来源=' + (mounted === null ? 'degraded（无 Profile）' : String(mounted.source)) +
      '，稳定段=' + String(plan === null ? 0 : plan.stableSections.length) +
      '，工具=' + String(allowedToolNames.length) +
      '，取数通道=' + (registered.some((item) => item.channel === 'mcp') ? 'mcp' : providerClient.mode)
  )
  if (registered.length > 0) {
    logger.notice(
      '工具通道归属：' +
        registered.map((item) => item.name + '→' + item.channel + '（Provider ' + item.providerId + '）').join('、')
    )
  }
  // 场景解析器：规则来自 Profile，缺省场景来自配置，记忆按 agent 分。
  const resolver = createSceneResolver({
    rules: mounted === null ? [] : intentRulesOf(mounted.profile),
    defaultScene: settings.scene,
    logger
  })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      try {
        await ledger.close()
      } catch (error) {
        logger.warn('关停时账本回传失败：' + describeError(error))
      }
      try {
        await providerClient.close()
      } catch (error) {
        logger.warn('关停时释放取数通道失败：' + describeError(error))
      }
      // 进程级收尾：上面归还的是本客户端持有的引用，这里再强制清空一次注册表。
      try {
        await shutdownAllMcp()
      } catch (error) {
        logger.warn('关停时清理残余 MCP 连接失败：' + describeError(error))
      }
    })
  }
  // ③ 回合段：prepend 保证本监听最先拿到 next() 链，能读到最新的 decision。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const { agent, turn, step, signal } = payload === null || payload === undefined ? {} : payload
      const decision = await next()
      if (decision === null || decision === undefined || decision.kind === 'reject') return decision
      if (signal !== undefined && signal !== null && signal.aborted === true) return decision
      const task = extractTaskText(decision.messages)
      if (task !== null && agent !== undefined && agent !== null) tasksByAgent.set(agent, task)
      if (step > 1 && wasInjected(agent, turn)) return decision
      if (mounted === null) return decision
      const effectiveTask = task === null ? taskFor(agent) : task
      const resolveStartedAt = highResNow()
      let resolution
      try {
        resolution = resolver.resolve(effectiveTask, agent)
      } catch (error) {
        if (error instanceof SdkSceneUnresolvedError && settings.failOpen === true) {
          logger.warn('本轮场景解析失败，按 failOpen 不注入回合段：' + describeError(error))
          return decision
        }
        throw error
      }
      const resolveMs = highResNow() - resolveStartedAt
      const mountedScene = mounted.profile.profile_name
      const previousScene = activeSceneOf(agent, settings.scene)
      let scene = resolution.scene
      let turnProfile = mounted.profile
      let staleThisTurn = false
      let blocked = null
      if (scene !== previousScene) {
        // 切场景：只读本地缓存，绝不在这条路径上发网络请求（零回源约束）。
        const cached = profileClient.readCached(scene)
        if (cached === null) {
          blocked = {
            code: 'SCENE_PROFILE_UNAVAILABLE',
            message:
              '本轮任务指向场景 ' + scene + '，但本会话已按场景 ' + mountedScene +
              ' 挂载，且本地没有 ' + scene + ' 的 Profile 缓存，无法切换口径。'
          }
          scene = previousScene
        } else {
          turnProfile = cached.profile
          activeSceneByAgent.set(agent, scene)
          // 切换路径拿到的是一份可能很久以前缓存的 Profile：超过 TTL 就必须显式
          // 告警，否则「过期口径静默生效」——页面照常出结论，只是结论建立在过期定义上。
          const staleness = profileClient.stalenessOf(cached)
          if (staleness.expired) {
            staleThisTurn = true
            logger.warn(
              '场景切换使用了已过期的本地缓存 Profile：场景=' + scene +
                '，缓存时刻=' + (cached.fetchedAt === null ? '未知' : cached.fetchedAt) +
                '（距今 ' + describeAgeMs(staleness.ageMs) + '）' +
                '，已超出 Profile 声明的有效期 ' + String(staleness.ttlSeconds) + ' 秒，' +
                '本轮口径很可能已过期。CEP 恢复后重新挂载即可刷新。'
            )
          } else if (staleness.unknown) {
            staleThisTurn = true
            logger.warn(
              '场景切换使用了无法判定新鲜度的本地缓存 Profile：场景=' + scene +
                '，缓存时刻缺失或不可解析，无法确认口径是否仍在有效期内。'
            )
          }
          logger.info('已按本地缓存切换场景：' + previousScene + ' 到 ' + scene)
        }
      }
      const turnTools = toolsForTurn(turnProfile, allowedToolNames)
      const manifestId = 'manifest_' + newUlid()
      const buildStartedAt = highResNow()
      if (!staleThisTurn && turnProfile === mounted.profile) {
        const mountedStaleness = profileClient.stalenessOf(mounted)
        if (mountedStaleness.expired && warnStaleOnce(agent, scene, mountedStaleness)) {
          staleThisTurn = true
          logger.warn(
            '当前会话使用的 Profile 已超出有效期：场景=' + scene +
              '，已超出 ' + String(mountedStaleness.ttlSeconds) + ' 秒（距今 ' +
              describeAgeMs(mountedStaleness.ageMs) + '）。' +
              '本轮口径很可能已过期，建议重启会话或等待 CEP 刷新。'
          )
        }
      }
      const text = renderTurnContextText({
        manifestId,
        scene,
        profile: turnProfile,
        tools: turnTools,
        blocked,
        stale: staleThisTurn
      })
      const buildMs = highResNow() - buildStartedAt
      try {
        ledger.record({
          profile: mounted.profile,
          scene,
          principal: settings.principal,
          resolvedBy: resolution.resolvedBy,
          tools: blocked === null ? turnTools : [],
          outcome: blocked === null ? 'success' : 'blocked',
          error: blocked === null ? null : { code: blocked.code, message: blocked.message },
          decisions: {
            route: 'local_profile',
            channel: providerClient.mode,
            degraded: blocked === null ? [] : ['scene_profile_unavailable'],
            resolution: {
              reason: resolution.reason,
              rule_id: resolution.ruleId,
              keywords: resolution.keywords,
              entities: resolution.entities
            }
          },
          latency: { resolve: resolveMs, route: 0, build: buildMs },
          manifestId,
          nowMs: Date.now()
        })
      } catch (error) {
        logger.warn('写本地账本失败（分析继续，审计缺口需人工补齐）：' + describeError(error))
      }
      markInjected(agent, turn)
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: name, form: 'snapshot', sections: [{ name, text }] }
      })
      return { ...decision, messages: [...decision.messages, message] }
    },
    { prepend: true }
  )
}

/**
 * 由 Profile 编译接入计划（宿主无关部分全部交给 SDK）。
 *
 * 为什么接入方式写错就拒绝启动、不做降级：猜一个值会得到「能跑但取错数据」的配置，
 * 那种失败在页面上一切正常，只是结论建立在错的数据源上——比装不上难查得多。
 * @param {object} profile Profile 产物。
 * @param {object} settings 归一化配置。
 * @param {object} logger 日志门面。
 * @returns {object} MountPlan。
 */
function buildPlan(profile, settings, logger) {
  try {
    return buildMountPlan(profile, {
      pathRoots: ROOT_HINTS,
      nodeExecutable: process.execPath,
      providerEnv: providerEnvOf(settings.cepBaseUrl),
      hostSupportsCli: true
    })
  } catch (error) {
    // 接入方式写错不是「这次没拿到」，猜一个值会得到「能跑但取错数据」的配置，
    // 因此拒绝启动，并把 SDK 的原文留在日志里。
    logger.warn('编译接入计划失败，拒绝启动：' + describeError(error))
    throw error
  }
}

/**
 * 挂载期拉取 Profile，并按失败类型决定降级或抛出。
 *
 * 降级策略是一条红线，三个分支的处置不能混：
 * 1. 读不懂（版本或形态不认识）：拒绝启动，无视 failOpen。读错字段比读不到更危险。
 * 2. CEP 明确拒绝（403 / 404 / 422）：不回落缓存。拿旧缓存冒充当前配置会让口径悄悄过期。
 * 3. CEP 不可达：profile-client 内部已尝试本地缓存（并告警），缓存也没有才轮到 failOpen。
 * @param {object} profileClient Profile 客户端。
 * @param {object} settings 归一化配置。
 * @param {object} logger 日志门面。
 * @returns {Promise<object|null>} Profile 拉取结果；降级时为 null。
 */
async function mountProfile(profileClient, settings, logger) {
  const stage = '挂载期拉取场景 Profile（场景=' + settings.scene + '）'
  try {
    return await profileClient.fetchProfile(settings.scene)
  } catch (error) {
    if (error instanceof ProfileSchemaError || error instanceof SdkProfileSchemaError) {
      logger.warn(stage + '被拒绝，不允许降级继续：' + describeError(error))
      throw error
    }
    if (error instanceof CepApiError && error.allowContinue !== true) {
      logger.warn(stage + '被 CEP 拒绝，不允许降级继续：' + describeError(error))
      throw error
    }
    if (error instanceof SdkCepApiError) {
      logger.warn(stage + '被 CEP 拒绝，不允许降级继续：' + describeError(error))
      throw error
    }
    if (settings.failOpen !== true) throw error
    logger.warn(stage + '失败，按 failOpen 降级继续（本轮没有场景约束）：' + describeError(error))
    return null
  }
}

/**
 * 判断「Profile 过期」这条告警本轮是否该打。
 *
 * 去重的理由：会话内每轮都做新鲜度巡检，每轮都打一条同样的警告会刷满 stderr，
 * 真正的新告警反而被淹没。按「agent + 场景 + 过期窗口」三元组去重：同一过期窗口
 * 只提醒一次，Profile 刷新后（fetchedAt 变化）会重新提醒，因此不会漏掉状态变化。
 * @param {object} agent Agent 实例，作为记忆键。
 * @param {string} scene 场景名。
 * @param {{ageMs: number|null, ttlSeconds: number}} staleness 新鲜度。
 * @returns {boolean} 是否应打这条告警。
 */
function warnStaleOnce(agent, scene, staleness) {
  if (agent === null || agent === undefined || typeof agent !== 'object') return true
  const periods = staleness.ttlSeconds > 0 && staleness.ageMs !== null
    ? Math.floor(staleness.ageMs / (staleness.ttlSeconds * 1000))
    : 0
  const key = scene + '@' + String(periods)
  if (staleWarnedByAgent.get(agent) === key) return false
  staleWarnedByAgent.set(agent, key)
  return true
}

/**
 * 校验并归一化配置。
 *
 * 不在挂载期猜默认值：缺必填项时立刻抛 TypeError，比让插件带着空 baseUrl 跑起来更
 * 容易定位——空 baseUrl 的失败会伪装成网络错误。
 * @param {Config} raw 外部传入的原始配置。
 * @returns {object} 归一化后的配置。
 */
function normalizeConfig(raw) {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('cep-context：缺少配置对象，至少要给出 cepBaseUrl 与 principal。')
  }
  const cepBaseUrl = raw.cepBaseUrl
  if (typeof cepBaseUrl !== 'string' || cepBaseUrl.trim() === '') {
    throw new TypeError('cep-context：cepBaseUrl 必填，例如 http://127.0.0.1:8010。')
  }
  const principal = raw.principal
  if (typeof principal !== 'string' || principal.trim() === '') {
    throw new TypeError('cep-context：principal 必填，例如 sub:u-cep-runtime@sf。')
  }
  if (raw.scopes !== undefined && !Array.isArray(raw.scopes)) {
    throw new TypeError('cep-context：scopes 必须是字符串数组。')
  }
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes
        .filter((scope) => typeof scope === 'string')
        .map((scope) => scope.trim())
        .filter((scope) => scope !== '')
    : []
  const sceneHint =
    typeof raw.sceneHint === 'string' && raw.sceneHint.trim() !== '' ? raw.sceneHint.trim() : null
  if (raw.failOpen !== undefined && typeof raw.failOpen !== 'boolean') {
    throw new TypeError('cep-context：failOpen 必须是布尔值。')
  }
  const failOpen = raw.failOpen === undefined ? true : raw.failOpen
  if (raw.cepToolProxy !== undefined && typeof raw.cepToolProxy !== 'boolean') {
    throw new TypeError('cep-context：cepToolProxy 必须是布尔值。')
  }
  if (raw.manifestAutoFlush !== undefined && typeof raw.manifestAutoFlush !== 'boolean') {
    throw new TypeError('cep-context：manifestAutoFlush 必须是布尔值。')
  }
  if (
    raw.providerByTool !== undefined &&
    (raw.providerByTool === null || typeof raw.providerByTool !== 'object' || Array.isArray(raw.providerByTool))
  ) {
    throw new TypeError('cep-context：providerByTool 必须是对象（工具名到 Provider 标识）。')
  }
  return {
    cepBaseUrl: cepBaseUrl.trim(),
    principal: principal.trim(),
    scopes,
    sceneHint,
    scene: sceneHint === null ? DEFAULT_SCENE : sceneHint,
    failOpen,
    cepHome: typeof raw.cepHome === 'string' ? raw.cepHome : null,
    cepToolProxy: raw.cepToolProxy === true,
    providerByTool: raw.providerByTool === undefined || raw.providerByTool === null ? {} : raw.providerByTool,
    tokenTtlSeconds: Number.isFinite(raw.tokenTtlSeconds) ? raw.tokenTtlSeconds : undefined,
    httpTimeoutMs: Number.isFinite(raw.httpTimeoutMs) ? raw.httpTimeoutMs : 15000,
    channelTimeoutMs: Number.isFinite(raw.channelTimeoutMs) ? raw.channelTimeoutMs : 20000,
    manifestAutoFlush: raw.manifestAutoFlush === undefined ? true : raw.manifestAutoFlush,
    manifestRetryDelayMs: Number.isFinite(raw.manifestRetryDelayMs) ? raw.manifestRetryDelayMs : 2000,
    manifestBatchIntervalMs: Number.isFinite(raw.manifestBatchIntervalMs)
      ? raw.manifestBatchIntervalMs
      : 15000
  }
}

/**
 * 建立分级日志门面。
 *
 * 【为什么 warn 一定要同时写 stderr】
 * DSH 的 dsh-app-boot 只给 ctx.logger 装了一个把 warn/error 收进「启动诊断缓冲」的
 * exporter，只有启动失败时才渲染出来；正常运行期间那些日志不落任何可见通道。本 profile
 * 是 stdio JSON-RPC 服务，降级信息只进那个缓冲等于静默降级。因此 warn 走双通道：
 * 结构化收集加 stderr。notice 走同一条 stderr，因为它写的是「本次按哪份 Profile 挂载」
 * 这类正常装配结论，运维与冒烟脚本必须看得见。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @returns {{info: Function, warn: Function, notice: Function}} 日志门面。
 */
function createLogger(ctx) {
  let logger
  try {
    logger = ctx.logger
  } catch {
    logger = undefined
  }
  const write = (level, text) => {
    try {
      process.stderr.write('[cep-context] ' + level + '：' + text + '\n')
    } catch {
      // stderr 都写不了时只能放弃：日志失败不该影响主流程。
    }
  }
  const call = (level, text) => {
    const method = logger === undefined || logger === null ? undefined : logger[level]
    if (typeof method !== 'function') return false
    // 用 %s 占位而不是直接拼进格式串：片段与 URL 里的 % 会被当占位符解析。
    method.call(logger, '%s', text)
    return true
  }
  return {
    info: (text) => {
      call('info', String(text))
    },
    warn: (text) => {
      const message = String(text)
      call('warn', message)
      write('warn', message)
    },
    notice: (text) => {
      const message = String(text)
      call('info', message)
      write('info', message)
    }
  }
}

/**
 * 把毫秒年龄渲染成人能读的时间量。
 *
 * 刻意不引入 dayjs 之类的依赖：只有这一个用途，手写三档足够，而且「多久以前」的精度
 * 到分钟即可，多一档反而更难读。
 * @param {number|null} ageMs 毫秒年龄；不可知时传 null。
 * @returns {string} 人类可读的年龄。
 */
function describeAgeMs(ageMs) {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs)) return '未知'
  const seconds = Math.round(ageMs / 1000)
  if (seconds < 60) return String(seconds) + ' 秒'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return String(minutes) + ' 分钟'
  return String(Math.round(minutes / 60)) + ' 小时'
}

/**
 * 把错误翻译成一句可读的原因，日志与异常文案共用。
 * @param {unknown} error 任意抛出物。
 * @returns {string} 原因描述。
 */
function describeError(error) {
  if (error instanceof CepApiError) {
    const continuing = error.allowContinue === true ? '，允许继续' : '，不允许继续'
    return 'CEP 业务错误 ' + error.code + continuing + '：' + error.message
  }
  if (error instanceof Error) return error.name + '：' + error.message
  return String(error)
}

/**
 * 高精度时钟（毫秒），用于账本里的耗时字段。
 *
 * 用 hrtime 而不是 Date.now：本地组装是纯内存操作，常在亚毫秒量级，毫秒精度的
 * Date.now 会把它们全压成 0，账本里就有一组永远为 0 的耗时字段。
 * @returns {number} 毫秒数（浮点）。
 */
function highResNow() {
  const hrtime = typeof process === 'undefined' ? undefined : process.hrtime
  if (hrtime !== undefined && hrtime !== null && typeof hrtime.bigint === 'function') {
    return Number(hrtime.bigint()) / 1e6
  }
  return Date.now()
}

/**
 * 注册 Profile 稳定段（消费接入计划的分段结构）。
 *
 * 段名与正文逐字来自 Profile，order 固定 1000：既有用例锁死了这两点，多改一个字
 * 都会让「稳定段来自 Profile」这条主张变成「稳定段来自运行时」。
 * @param {object} ctx 插件上下文。
 * @param {object} plan 接入计划。
 * @param {object} logger 日志门面。
 * @returns {void}
 */
function registerStableSections(ctx, plan, logger) {
  const sections = Array.isArray(plan.stableSections) ? plan.stableSections : []
  if (sections.length === 0) {
    logger.warn('Profile 的稳定段为空：本次没有角色约束，模型将按通用行为作答。')
    return
  }
  for (const section of sections) {
    ctx.systemPrompt.section({ name: section.section, order: SECTION_ORDER, text: section.content })
  }
  logger.info('已注册 ' + String(sections.length) + ' 条 Profile 稳定段。')
}

/**
 * 注册「CEP 未连接」占位段。
 *
 * 目的不是让提示词好看，而是让模型知道这次没有场景约束——否则它会用常识伪装成场景
 * 知识，产出一份看起来正常、实际不可审计的结论。
 * @param {object} ctx 插件上下文。
 * @returns {void}
 */
function registerUnavailableSection(ctx) {
  const text = [
    'CEP 上下文服务未连接，本次没有可用的场景约束。',
    '因此：不要假设任何业务口径、指标定义、业务语义、历史案例或 SOP。',
    '凡是需要这些内容的结论，必须明确说明缺少 CEP 支撑，而不要编造或凭常识补齐。'
  ].join('\n')
  ctx.systemPrompt.section({ name: UNAVAILABLE_SECTION, order: SECTION_ORDER, text })
}

/**
 * 把接入计划里的 Skill 正文注入稳定段。
 *
 * 【为什么 Skill 不是工具】Skill 讲的是一套做法，每轮都要在上下文里才能起作用；
 * 做成工具意味着「模型得先想到去调它」，而它恰恰用来告诉模型「该想什么」——两者互为
 * 前提，做成工具就永远调不到。段名前缀与 order 1001 被既有用例锁死，不能改。
 * @param {object} ctx 插件上下文。
 * @param {object} plan 接入计划。
 * @param {object} logger 日志门面。
 * @returns {void}
 */
function registerSkillSections(ctx, plan, logger) {
  const loaded = loadSkillBodies(plan)
  for (const item of loaded.bodies) {
    if (item.missing === true || item.content === '') continue
    ctx.systemPrompt.section({
      name: 'context:skill:' + item.providerKey,
      order: SKILL_SECTION_ORDER,
      text: item.content
    })
    logger.info(
      '已注入 Skill 行为指引到稳定段：context:skill:' + item.providerKey +
        '（来源 ' + item.path + '）'
    )
  }
  for (const warning of loaded.warnings) logger.warn(warning)
}

/**
 * 从接入计划里反查「工具名到通道」的归属。
 *
 * 白名单是 mcp__server__tool 形态，而注册名必须是 Profile 原名（既有用例锁死），
 * 因此这里做一次方向转换：调用侧要回答的是「这个工具挂到哪个 server 上」。
 * @param {object} plan 接入计划。
 * @returns {{serverByTool: Map<string, string>, cliByName: Map<string, object>}} 归属表。
 */
function channelIndex(plan) {
  const serverByTool = new Map()
  const allowed = plan === null || !Array.isArray(plan.allowedTools) ? [] : plan.allowedTools
  for (const entry of allowed) {
    if (!entry.startsWith('mcp__')) continue
    const rest = entry.slice(5)
    const cut = rest.lastIndexOf('__')
    if (cut <= 0) continue
    serverByTool.set(rest.slice(cut + 2), rest.slice(0, cut))
  }
  const cliByName = new Map()
  const cliTools = plan === null || !Array.isArray(plan.cliTools) ? [] : plan.cliTools
  for (const item of cliTools) {
    if (typeof item.name === 'string') cliByName.set(item.name, item)
  }
  return { serverByTool, cliByName }
}

/**
 * 把 Profile 声明的工具注册为原生 DSH 工具（全局一次）。
 *
 * 判定源换成接入计划：mcp 工具在 allowedTools 里、cli 工具在 cliTools 里，两者都没有
 * 而声明了 http 通道的走旧直读路径，channel=skill 的跳过（正文已经进了稳定段）。
 * 表外工具不再被门禁拦掉：CEP 新增工具名是正常演进，认不出用途只说明标签可以更具体。
 * @param {object} ctx 插件上下文。
 * @param {object} input plan、tools、providerClient 等。
 * @returns {{name: string, channel: string, providerId: string, constraints: object}[]} 已注册工具清单。
 */
function registerCepTools(ctx, input) {
  const plan = input.plan
  if (plan === null) return []
  const tools = Array.isArray(input.tools) ? input.tools : []
  const logger = input.logger
  const index = channelIndex(plan)
  const channels = new Map()
  const registered = []
  for (const spec of tools) {
    if (spec === null || typeof spec !== 'object') continue
    const toolName = typeof spec.name === 'string' ? spec.name : ''
    if (toolName === '') continue
    const rawChannel = typeof spec.channel === 'string' ? spec.channel.trim() : ''
    // 白名单判定交给 SDK（全名与裸名都认，依据是 MountPlan.allowedTools 而不是宿主的
    // 工具清单）：这里只保留「命中白名单 → 走 mcp 通道」这一步通道归属。
    let channel
    if (isToolAllowed(plan, toolName).allowed) {
      channel = 'mcp'
    } else if (index.cliByName.has(toolName)) {
      channel = 'cli'
    } else if (rawChannel === '' || rawChannel === 'http') {
      channel = 'http'
    } else if (rawChannel === 'skill') {
      logger.warn(
        '跳过 Skill 通道的工具 ' + JSON.stringify(toolName) + '：' +
          '该通道只提供行为指引（已作为稳定段注入），不提供取数；' +
          '如果它确实需要取数，应在 Profile 里改用 mcp 或 cli 通道。'
      )
      continue
    } else {
      // 认不出的通道由 SDK 在接入计划里告警并跳过，这里只补一条通道归属日志。
      logger.warn('跳过通道未接入的工具 ' + JSON.stringify(toolName) + '：通道=' + JSON.stringify(rawChannel) + '。')
      continue
    }
    let providerId
    try {
      providerId = channel === 'mcp'
        ? index.serverByTool.get(toolName)
        : channel === 'cli'
          ? index.cliByName.get(toolName).providerKey
          : input.providerClient.resolveProviderId({
              toolName,
              purpose: purposeOf(toolName),
              scope: scopeOf(spec)
            })
    } catch (error) {
      logger.warn('跳过无法确定 Provider 的工具 ' + JSON.stringify(toolName) + '：' + describeError(error))
      continue
    }
    try {
      ctx.tools.register(
        buildToolDefinition({
          spec,
          toolName,
          channel,
          providerId,
          plan,
          index,
          channels,
          providerClient: input.providerClient,
          cepBaseUrl: input.cepBaseUrl,
          channelTimeoutMs: input.channelTimeoutMs,
          logger,
          fallbackScene: input.fallbackScene
        })
      )
      registered.push({ name: toolName, channel, providerId, constraints: spec.constraints })
    } catch (error) {
      logger.warn('注册 CEP 工具 ' + toolName + ' 失败：' + describeError(error))
    }
  }
  if (registered.length > 0) {
    logger.info(
      '已注册 CEP 工具：' +
        registered.map((item) => item.name + '（通道 ' + item.channel + '）').join('、')
    )
  }
  return registered
}

/**
 * 取工具名对应的用途（用于 http 通道的 purpose 与回合段标签）。
 * @param {string} toolName 工具名。
 * @returns {string} 用途；未登记时为空串。
 */
function purposeOf(toolName) {
  const purpose = PURPOSE_BY_TOOL[toolName]
  return purpose === undefined ? '' : purpose
}

/**
 * 取工具声明的授权范围。
 * @param {object} spec Profile 里的工具声明。
 * @returns {string|undefined} scope。
 */
function scopeOf(spec) {
  return spec.authz !== null && typeof spec.authz === 'object' && typeof spec.authz.scope === 'string'
    ? spec.authz.scope
    : undefined
}

/**
 * 构造一个 CEP 工具定义。
 *
 * 工具执行时才按需取数（C2）：mcp 与 cli 交给 SDK 的执行器，http 交给 provider 入口。
 * 默认参数合并与 {task} 替换也由 SDK 负责（mergeToolArguments）。执行失败原样抛出，
 * 让模型看到「取数失败」，而不是拿到一段编造的空白结论。
 * @param {object} input spec、toolName、channel、providerId 等。
 * @returns {object} ToolDefinition。
 */
function buildToolDefinition(input) {
  const spec = input.spec
  const toolName = input.toolName
  const purpose = purposeOf(toolName)
  const label = PURPOSE_LABELS[purpose] === undefined ? '业务知识' : PURPOSE_LABELS[purpose]
  const description =
    typeof spec.description === 'string' && spec.description.trim() !== ''
      ? spec.description
      : '按需检索 CEP 的' + label + '。返回的片段带来源，引用时标注来源。'
  const constraints = normalizeConstraints(spec.constraints)
  const logger = input.logger
  const providerClient = input.providerClient
  const fallbackScene = input.fallbackScene
  return {
    name: toolName,
    description,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      // 取文本由 SDK 负责，见 extractToolResultText：DSH 的返回值可能是 {text}、字符串
      // 或块数组，只读 value.text 会让其中一种形态在渲染时变成 undefined。
      render: (_args, value) => [{ type: 'text', text: extractToolResultText(value) }]
    },
    async execute(args, exec) {
      const agent = exec === undefined || exec === null ? undefined : exec.agent
      const task = taskFor(agent)
      const scene = activeSceneOf(agent, fallbackScene)
      const warnings = []
      // 默认参数与 {task} 替换由 SDK 负责：接入描述自带默认值 < 场景固化默认值 < 本轮调用参数。
      // 入参视图也从 SDK 取（toolArgumentView）：默认参数表在接入计划里已按工具名合并好，
      // 适配器不需要再认识 Profile 的工具结构。
      const callArgs =
        constraints !== null && typeof constraints === 'object' ? constraints : {}
      const merged = mergeToolArguments(toolArgumentView(input.plan, toolName), callArgs, {
        task,
        warnings
      })
      for (const warning of warnings) logger.warn(warning)
      let result
      if (input.channel === 'mcp' || input.channel === 'cli') {
        const channel = channelForTool(input, toolName)
        result = await channel.invoke(toolName, merged)
      } else {
        result = await providerClient.read({
          toolName,
          purpose,
          constraints: constraints === null ? undefined : constraints,
          task,
          scene,
          scope: scopeOf(spec),
          providerId: input.providerId,
          channel: 'http'
        })
      }
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        logger.warn('CEP 工具 ' + toolName + ' 返回告警：' + result.warnings.join('；'))
      }
      if (input.channel === 'mcp' || input.channel === 'cli') {
        const diag = result.diagnostics === undefined ? {} : result.diagnostics
        logger.info(
          'CEP 工具 ' + toolName + ' 经 ' + input.channel + ' 通道取数：' +
            'Provider=' + String(input.providerId) +
            '，耗时 ' + String(Math.round(result.latencyMs)) + ' ms' +
            '，片段 ' + String(Array.isArray(result.fragments) ? result.fragments.length : 0) + ' 条' +
            (diag.command === undefined ? '' : '，进程命令=' + String(diag.command) + ' ' + (Array.isArray(diag.args) ? diag.args.join(' ') : ''))
        )
      }
      return { text: formatFragments(result) }
    }
  }
}

/**
 * 按通道取（并缓存）通道实例。
 *
 * 缓存键是通道名加 Provider 加 server 名：切场景后同一 Provider 可能换了接入描述，
 * 只按 Provider 缓存会让第二个场景拿到第一个场景的连接。cwd 传代码根：接入计划里的
 * 参数已经锚定，但 Provider 自己写的相对路径仍需要一个稳定的工作目录。
 * @param {object} input buildToolDefinition 的入参。
 * @param {string} toolName 工具名。
 * @returns {object} 通道实例。
 */
function channelForTool(input, toolName) {
  const serverName = input.index.serverByTool.get(toolName)
  const key = input.channel + '|' + input.providerId + '|' + String(serverName)
  const existing = input.channels.get(key)
  if (existing !== undefined) return existing
  const created = input.channel === 'mcp'
    ? createMcpChannel({
        server: input.plan.mcpServers[serverName],
        cwd: CODE_ROOT,
        timeoutMs: input.channelTimeoutMs,
        logger: input.logger
      })
    : createCliChannel({
        server: input.index.cliByName.get(toolName),
        providerEnv: providerEnvOf(input.cepBaseUrl),
        timeoutMs: input.channelTimeoutMs,
        logger: input.logger
      })
  input.channels.set(key, created)
  return created
}

/**
 * 归一化工具约束：空对象视同未声明，避免向 Provider 发一个空壳 constraints。
 * @param {unknown} constraints Profile 声明的约束。
 * @returns {object|string|null} 可直接下发的约束。
 */
function normalizeConstraints(constraints) {
  if (constraints === null || constraints === undefined) return null
  if (typeof constraints === 'string') return constraints.trim() === '' ? null : constraints
  if (typeof constraints !== 'object') return null
  return Object.keys(constraints).length === 0 ? null : constraints
}

/**
 * 读取某个 agent 本轮的 task 文本。
 * @param {object|undefined} agent 调用的 agent，可能缺省。
 * @returns {string} Provider 的 task 参数。
 */
function taskFor(agent) {
  if (agent !== undefined && agent !== null) {
    const task = tasksByAgent.get(agent)
    if (typeof task === 'string' && task.trim() !== '') return task
  }
  return EMPTY_TASK
}

/**
 * 取某个 agent 当前生效的场景名。
 * @param {object|undefined} agent agent，可能缺省。
 * @param {string} fallback 缺省场景（配置里的 sceneHint）。
 * @returns {string} 场景名。
 */
function activeSceneOf(agent, fallback) {
  if (agent === undefined || agent === null) return fallback
  const scene = activeSceneByAgent.get(agent)
  return typeof scene === 'string' && scene !== '' ? scene : fallback
}

/**
 * 取本轮实际要下发的工具清单：本轮 Profile 声明的工具与已注册工具的并集取交集。
 *
 * 为什么要取交集：切场景后新 Profile 可能声明了挂载期没注册的工具，模型若看到它就会
 * 去调用一个不存在的工具；反过来挂载期注册了但新 Profile 不声明的工具，属于该场景
 * 不需要的能力，也不该继续下发。
 * @param {object} profile 本轮生效的 Profile。
 * @param {string[]} registeredNames 已注册的全局工具名。
 * @returns {object[]} 工具声明清单。
 */
function toolsForTurn(profile, registeredNames) {
  if (profile === null || profile === undefined || !Array.isArray(profile.tools)) return []
  const allowed = []
  for (const spec of profile.tools) {
    if (spec === null || typeof spec !== 'object') continue
    const toolName = typeof spec.name === 'string' ? spec.name : ''
    if (toolName === '' || !registeredNames.includes(toolName)) continue
    allowed.push(spec)
  }
  return allowed
}

/**
 * 把 CEP 片段拼成一段文本，每条都带来源（便于模型引用与事后核对）。
 *
 * 过滤条数与告警要转述给模型：取数过程降级了，结论的把握程度必须跟着降；只写进日志
 * 会让模型误以为这是一次干净的结果。
 * @param {object} result Provider 直读或通道调用的返回。
 * @returns {string} 模型可读文本。
 */
function formatFragments(result) {
  const parts = []
  const fragments = Array.isArray(result.fragments) ? result.fragments : []
  for (const fragment of fragments) {
    parts.push(renderFragment(fragment))
  }
  if (parts.length === 0) {
    parts.push('CEP 未返回任何片段：本条结论缺少 CEP 支撑，请如实说明。')
  }
  if (result.filteredOut > 0) {
    parts.push('（CEP 过滤掉 ' + String(result.filteredOut) + ' 条不适配片段，未出现在上述内容中。）')
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    parts.push('（CEP 告警：' + result.warnings.join('；') + '）')
  }
  return parts.join('\n\n')
}

/**
 * 渲染单条片段：标题（可选）+ 来源 + 正文。
 * @param {unknown} fragment CEP 片段。
 * @returns {string} 渲染结果。
 */
function renderFragment(fragment) {
  if (fragment === null || typeof fragment !== 'object') return safeStringify(fragment)
  const lines = []
  const title = pickString(fragment, ['title'])
  if (title !== null) lines.push('标题：' + title)
  lines.push('来源：' + (fragmentSource(fragment) === null ? '(来源未标注)' : fragmentSource(fragment)))
  const body = fragmentBody(fragment)
  lines.push(body === null ? safeStringify(fragment) : body)
  return lines.join('\n')
}

/**
 * 取片段来源标识；不同 Provider 的字段命名不统一，这里按常见顺序回退。
 * @param {object} fragment CEP 片段。
 * @returns {string|null} 来源标识。
 */
function fragmentSource(fragment) {
  const direct = pickString(fragment, ['source_uri', 'sourceUri', 'uri', 'url'])
  if (direct !== null) return direct
  const source = fragment.source
  if (source !== null && typeof source === 'object') {
    return pickString(source, ['uri', 'url', 'id', 'name'])
  }
  return null
}

/**
 * 取片段正文。
 * @param {object} fragment CEP 片段。
 * @returns {string|null} 正文。
 */
function fragmentBody(fragment) {
  return pickString(fragment, ['content', 'text', 'body', 'snippet'])
}

/**
 * 在若干候选键里取第一个非空字符串。
 * @param {object} source 取值对象。
 * @param {string[]} keys 候选键。
 * @returns {string|null} 取到的字符串。
 */
function pickString(source, keys) {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * 序列化任意值用于兜底展示（不抛错）。
 * @param {unknown} value 任意值。
 * @returns {string} 文本表示。
 */
function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 渲染本轮要注入的文本：manifest 归属 + 场景 + 轮次模板 + 工具约束摘要。
 *
 * C2：这里只出现轮次模板与约束，绝不出现片段内容——片段只在模型调用工具时才进入
 * 上下文，保证每条业务知识都可追溯到一次工具调用。口径可能过期这件事必须让模型看到，
 * 不能只写进 stderr：运维看日志，模型看上下文。
 * @param {object} input manifestId、scene、profile、tools、blocked、stale。
 * @returns {string} 注入文本。
 */
function renderTurnContextText(input) {
  const lines = []
  lines.push('[CEP 回合上下文] manifest_id：' + String(input.manifestId))
  if (typeof input.scene === 'string' && input.scene !== '') {
    lines.push('场景：' + input.scene)
  }
  // 口径可能过期这件事必须让模型看到，不能只写进 stderr。
  if (input.stale === true) {
    lines.push(
      '【口径提醒】本轮使用的场景配置来自本地缓存且已超出有效期，' +
        '指标口径可能已经变更。涉及具体数值与版本的结论必须标注「口径待确认」' +
        '并以 assumptions 说明，不得当作已验证事实交付。'
    )
  }
  const blocked = input.blocked
  if (blocked !== null && blocked !== undefined) {
    lines.push(blocked.message)
    lines.push(
      '为避免用错口径，本轮不注入任何工具约束与轮次模板：涉及业务口径的结论必须明确说明缺少 CEP 支撑，不要编造。'
    )
    lines.push(
      '需要按新场景分析时：请新建会话，或把配置里的 sceneHint 改成该场景并重启运行时，让它按新场景挂载 Profile。'
    )
    return lines.join('\n')
  }
  const template = input.profile === undefined || input.profile === null ? null : input.profile.turn_template
  const templateText =
    template !== null && template !== undefined && typeof template.content === 'string'
      ? template.content.trim()
      : ''
  if (templateText !== '') lines.push(templateText)
  const tools = Array.isArray(input.tools) ? input.tools : []
  if (tools.length > 0) {
    lines.push('本轮可用业务工具（业务知识必须按需调用取回，本轮未预取任何片段）：')
    for (const spec of tools) {
      if (spec === null || typeof spec !== 'object' || typeof spec.name !== 'string') continue
      const purpose = purposeOf(spec.name)
      const label = purpose === '' ? '用途未登记' : PURPOSE_LABELS[purpose]
      const constraints = normalizeConstraints(spec.constraints)
      lines.push('- ' + spec.name + '：' + label + renderToolConstraints(constraints))
    }
  } else {
    lines.push('本轮没有可用的业务工具：涉及业务口径的结论需明确说明缺少 CEP 支撑。')
  }
  lines.push('引用工具结果时标注来源；工具未返回内容时如实说明，不要编造。')
  return lines.join('\n')
}

/**
 * 渲染单个工具的口径约束。
 *
 * 【为什么空约束不能写成「约束：（无）」】那样读起来像「本工具本来就不需要口径约束」，
 * 而实际的语义是「这一轮没有把口径下发下来」——空约束是缺陷，没有约束是事实，两者对
 * 模型的影响完全不同：前者必须提醒这次取数没有口径保护，后者才能按无约束正常处理。
 * @param {object|string|null} constraints 已归一化的约束；null 表示这一轮没有。
 * @returns {string} 追加到工具行尾的片段。
 */
function renderToolConstraints(constraints) {
  if (constraints === null) return '；本轮未下发口径约束'
  return '；约束：' + safeStringify(constraints)
}

/**
 * 从 decision.messages 里取「用户自己说的话」作为 task。
 *
 * 不能直接取最后一条 user 消息：pre-step 是 waterfall，其他插件（例如 dsh-time-context）
 * 会在 next() 之后往尾部追加自己的 snapshot 消息，那不是我们的任务原文。因此优先取
 * source.kind 为 user 的消息，必要时回退到「非 snapshot 注入」的最后一条。
 * @param {unknown} messages decision.messages。
 * @returns {string|null} 任务原文。
 */
function extractTaskText(messages) {
  if (!Array.isArray(messages)) return null
  let fallback = null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    // 消息内容与工具结果同形（字符串或内容块数组），取文本由 SDK 负责，见
    // extractToolResultText；这里只把空文本压成「没有任务原文」。
    const raw = extractToolResultText(message.content)
    if (raw.trim() === '') continue
    if (fallback === null) fallback = raw
    if (isUserAuthored(message)) return raw
  }
  return fallback
}

/**
 * 判断一条消息是否来自用户本人（而不是插件注入的 snapshot）。
 * @param {object} message 消息。
 * @returns {boolean} 是否用户原话。
 */
function isUserAuthored(message) {
  const source = message.source
  if (source === null || typeof source !== 'object') return false
  return source.kind === 'user'
}

/**
 * 本 turn 是否已注入过。
 * @param {object|undefined} agent agent。
 * @param {number} turn 回合号。
 * @returns {boolean} 是否已注入。
 */
function wasInjected(agent, turn) {
  if (agent === undefined || agent === null) return false
  const turns = injectedTurnsByAgent.get(agent)
  return turns !== undefined && turns.has(turn)
}

/**
 * 记录本 turn 已注入。
 * @param {object|undefined} agent agent。
 * @param {number} turn 回合号。
 * @returns {void}
 */
function markInjected(agent, turn) {
  if (agent === undefined || agent === null) return
  const existing = injectedTurnsByAgent.get(agent)
  if (existing === undefined) {
    injectedTurnsByAgent.set(agent, new Set([turn]))
    return
  }
  existing.add(turn)
}

/**
 * 取 createUserMessage 工厂。
 *
 * 依次尝试：bare specifier（装了依赖时可用）→ DSH 安装目录里的 dsh-llm → 等价的本地
 * 实现。本地实现与 dsh-llm 的 createUserMessage 逐字段一致：role 固定 user、id 用随机
 * uuid、结构化克隆后深冻结。
 * @param {object} logger 日志门面。
 * @returns {Promise<(input: object) => object>} 消息工厂。
 */
async function loadCreateUserMessage(logger) {
  const candidates = ['@deepseek-ai/dsh-llm']
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    const parent = dirname(installDir)
    candidates.push(pathToFileURL(join(parent, 'dsh-llm', 'lib', 'index.js')).href)
    candidates.push(
      pathToFileURL(join(installDir, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')).href
    )
  }
  for (const specifier of candidates) {
    try {
      const loaded = await import(specifier)
      if (typeof loaded.createUserMessage === 'function') return loaded.createUserMessage
    } catch {
      // 这条路径走不通就换下一条，不把加载失败抛给挂载流程。
    }
  }
  logger.info('未加载到 @deepseek-ai/dsh-llm，改用等价本地实现构造注入消息。')
  return createUserMessageFallback
}

/**
 * 构造一条 user 角色注入消息（createUserMessage 的等价实现）。
 * @param {object} input content 与 source。
 * @returns {object} 深冻结的消息。
 */
function createUserMessageFallback(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: randomUUID() }))
}

/**
 * 递归冻结对象，避免注入消息被下游改写。
 * @param {unknown} value 待冻结值。
 * @returns {unknown} 冻结后的值。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}
