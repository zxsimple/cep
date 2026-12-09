/**
 * CEP 参考 Agent Runtime 的 cep-context 插件（Cordis 插件，挂 DSH 内核）。
 *
 * 【本次改造的主线：从「每轮问 CEP」改为「自持 Profile 本地执行」】
 *
 * 改造前的链路是：挂载期 POST /v1/context/resolve 拿 Bundle，之后每一轮
 * agent/pre-step 再发一次 resolve，每次取数都经 POST /v1/tools/invoke。
 * 两个实测缺陷都源于这条链路：
 *
 *   ① 多轮对话第三轮 SCENE_UNRESOLVED：每轮只拿当前这一句去命中意图规则，
 *      「那改善建议呢，按 SOP 该怎么做」不含任何关键词，服务端 Fail Closed；
 *   ② 第二轮 query_metric 的 definition_version=v2.3 静默丢失，只剩
 *      require_source_uri：Spec 的 context 只有 budget 与 sources，没有声明
 *      场景级口径的地方，口径只能靠每轮任务文本命中指标名来倒推。
 *
 * 根因是「场景与口径被当成每轮的运行时推断」。而它们本来是配置。于是改造为：
 *
 *   挂载期（一次）：GET /v1/profiles/{scene} 取 Profile，支持 ETag/304，
 *     内存加磁盘双层缓存。CEP 不可达但本地有缓存时用缓存启动并打明显警告——
 *     这是解耦的核心收益，必须能演示。
 *   稳定段：来自 Profile.stable_sections。
 *   工具集：来自 Profile.tools，constraints 已固化（含 measure 与 definition_version）。
 *   回合段：本地渲染 Profile.turn_template 加工具约束摘要，零网络。
 *   场景解析：本地确定性匹配 Profile.intent_rules，零命中沿用上一次，再兜底配置场景。
 *   取数：直连 POST /v1/providers/{id}/read，带 Bearer capability token。
 *   账本：本地 JSONL 先落盘，之后批量 POST /v1/manifests/batch（按 manifest_id 幂等）。
 *
 * 【必须守住的三条架构约束】（违反即返工）
 *
 *   C1 本文件不出现任何 token 统计或估算：不引入 tokenizer、不按字数折算
 *      token、不判断「够不够放」。预算裁剪是 CEP 编译 Profile 时的职责。
 *
 *   C2 不预取业务数据。稳定段只放角色约束；回合段只放 turn_template 与工具
 *      约束摘要，绝不注入任何工具片段（fragments）。业务口径、指标定义、业务
 *      语义、历史案例一律由模型在需要时调用工具取回。这条保证上下文可解释：
 *      模型看到的业务内容，都能对应到一次可审计的工具调用。
 *
 *   C3 每条注入消息都带 source 归属（kind 为插件名，form 为 snapshot），
 *      否则事后无法判断某段文本由谁注入、能否追溯。
 *
 * 【两个文件级选择的原因】
 *   - 不静态 import @deepseek-ai/dsh-llm：插件以 file: 链接装进 profile，真实
 *     路径在项目里，Node 默认解析找不到 DSH 安装目录下的 @deepseek-ai/* 包。
 *     静态 import 会让插件在加载期 MODULE_NOT_FOUND，整个 profile 起不来。
 *   - 工具注册在全局作用域：DSH 的 tools.restrict() 只校验「全局可限制工具名」，
 *     在 agent.ctx 里注册再 restrict 同名工具会抛 unknown global tool。因此先在
 *     ctx.tools 全局注册，再由 agent/created 对每个 agent 施加 allow 白名单。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { CepApiError, createCepClient, createJsonTransport } from './cep-client.js'
import { createCapabilityClient } from './capability.js'
import { injectSkills } from './channels/skill.js'
import { shutdownAll as shutdownAllChannels } from './channels/mcp.js'
import { createManifestLedger, newUlid } from './manifest-ledger.js'
import { ProfileSchemaError, createProfileClient, resolveCepHome } from './profile-client.js'
import { ChannelConfigError, createProviderClient, resolveChannelName } from './provider-client.js'
import { SceneUnresolvedError, createSceneResolver } from './scene-resolver.js'

/** Cordis 插件名；同时作为所有注入消息的 source.kind（C3）。 */
export const name = 'cep-context'

/** 本插件依赖的两个服务：提示词注册表与工具注册表。 */
export const inject = ['systemPrompt', 'tools']

/**
 * 插件配置。
 * @typedef {object} Config
 * @property {string} cepBaseUrl CEP 服务根地址，例如 http://127.0.0.1:8010（必填）。
 * @property {string} principal 主体引用，写入 X-CEP-Principal（必填）。
 * @property {string[]} [scopes] 能力域 scope 列表；默认 []。
 * @property {string|null} [sceneHint] 显式场景名；默认 null 表示用缺省场景。
 * @property {string} [agentId] 发起解析的 Agent 标识；默认 'cep_runtime_agent'。
 * @property {boolean} [failOpen] CEP 不可用或业务错误时是否降级继续；默认 true。
 * @property {string|null} [cepHome] 隔离 home（Profile 缓存与本地账本根）；默认按环境推导。
 * @property {boolean} [cepToolProxy] 是否回落到 deprecated 的 /v1/tools/invoke；默认 false。
 * @property {object} [providerByTool] 工具名到 Provider 的显式覆盖。
 * @property {number} [tokenTtlSeconds] capability token 申请的有效期；默认按服务端上限。
 * @property {number} [channelTimeoutMs] mcp/cli 通道单次调用上限；默认 20000。
 * @property {boolean} [manifestAutoFlush] 是否定时批量回传账本；默认 true。
 */

/** 稳定段的排序值：排在人格之后、工具说明之前，具体顺序交给注册表决定。 */
const SECTION_ORDER = 1000

/**
 * Skill 行为指引的排序值：紧随稳定段之后。
 *
 * 排在稳定段之后而不是之前，是因为稳定段里的角色约束与硬性纪律优先级更高；
 * Skill 讲的是「按什么步骤办事」，属于对纪律的展开，不是对它的覆盖。
 */
const SKILL_SECTION_ORDER = SECTION_ORDER + 1

/** CEP 未连接时注册的占位段名；与稳定段同序，便于整体替换。 */
const UNAVAILABLE_SECTION = 'context:cep-unavailable'

/** 缺省场景：当前唯一已发布的场景，也即 cordis.patch.yml 的默认值。 */
export const DEFAULT_SCENE = 'timeliness-analysis'

/**
 * 任务缺省文本：本步没有新用户消息、且本 agent 从未记录过任务时使用。
 *
 * 为什么不用挂载任务冒充：那是一句「加载场景约束与工具清单」，把它当成业务
 * 任务下发给 Provider 只会污染相关性判断。这里的措辞明确表明「没有任务原文」。
 */
const EMPTY_TASK = '（运行时未捕获到本轮任务原文）'

/** 工具用途固定映射表：工具名到取数用途。表外工具名跳过并记 warning。 */
const PURPOSE_BY_TOOL = Object.freeze({
  query_metric: 'metric_definitions',
  query_ontology: 'business_semantics',
  search_kb: 'historical_cases_and_sop'
})

/** 用途的中文说明，用于拼接工具描述与回合段文本。 */
const PURPOSE_LABELS = Object.freeze({
  metric_definitions: '指标口径与度量定义',
  business_semantics: '业务语义与本体口径',
  historical_cases_and_sop: '历史案例与作业 SOP'
})

/**
 * CEP 工具的入参 schema：空对象。
 *
 * 工具调用只表达「取哪一类业务知识」，取数所需的 task 与 constraints 由插件
 * 从运行时状态补齐；开放无意义的入参只会让模型误以为能改写检索条件。
 * 注意这里必须是 JSON Schema（required 为数组），不是 defineTool 的 spec 形式。
 */
const TOOL_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
  required: []
})

/** CEP 工具的标准返回值 schema：一段已拼好的文本。 */
const TOOL_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    text: { type: 'string', description: '已拼好的片段文本，每条带来源，可直接引用。' }
  },
  additionalProperties: false,
  required: ['text']
})

/** agent 到本轮任务文本：工具执行时要用它作为 Provider 的 task。 */
const tasksByAgent = new WeakMap()

/** 每个 agent 上次已告警的「场景@过期周期」，用于 Profile 过期告警去重。 */
const staleWarnedByAgent = new WeakMap()

/** agent 到已注入的 turn 集合：同一 turn 只注入一次。 */
const injectedTurnsByAgent = new WeakMap()

/**
 * agent 到当前生效的场景名。
 *
 * 缺省为挂载期由 sceneHint 决定的场景；只有当本地意图规则明确命中**另一个**
 * 场景、且该场景的 Profile 在本地缓存里可取（零网络）时才切换。切换的口径来自
 * 那份缓存 Profile，而不是靠猜。
 */
const activeSceneByAgent = new WeakMap()

/**
 * 注册插件本体的四件事：稳定段、工具集、白名单、回合段。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {Config} config 插件配置。
 * @returns {Promise<void>} 挂载完成。
 */
export async function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const logger = createLogger(ctx)
  const cepHome = resolveCepHome(settings.cepHome)

  // 一条传输通道，四类端点共用：Profile、凭证、Provider 直读、账本批量。
  const transport = createJsonTransport({
    baseUrl: settings.cepBaseUrl,
    timeoutMs: settings.httpTimeoutMs
  })

  const profileClient = createProfileClient({
    transport,
    principal: settings.principal,
    scopes: settings.scopes,
    cacheDir: join(cepHome, 'profiles'),
    logger
  })

  // 注入消息工厂只解析一次：挂载期加载失败时退到等价本地实现，不影响后续回合。
  const createUserMessage = await loadCreateUserMessage(logger)

  // 挂载期只拉一次 Profile。之后整场会话不再回源取配置。
  const mounted = await mountProfile(profileClient, settings, logger)

  // ① 稳定段：来自 Profile.stable_sections；降级时注册占位段。
  if (mounted === null) {
    registerUnavailableSection(ctx)
  } else {
    registerStableSections(ctx, mounted.profile, logger)
    // ①' Skill 通道：Profile.providers[] 里 channel=skill 的那些 Provider 只提供
    // 行为指引，不提供取数。它们的正文属于「每轮都要在上下文里」的内容，
    // 因此在这里注入稳定段，而不是做成一个工具让模型去调。
    registerSkillSections(ctx, mounted.profile, logger)
  }

  const capability = createCapabilityClient({
    transport,
    principal: settings.principal,
    scopes: settings.scopes,
    logger,
    ttlSeconds: settings.tokenTtlSeconds
  })
  // 凭证只在 http 通道需要：mcp/cli 直连 Provider，Provider 自己做数据级 ACL。
  // 因此这里 capability 仍然创建（http 通道与凭证签发是既有能力），但 mcp/cli
  // 两条分支不会向它要票。详见 provider-client 的文件头说明。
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

  // 本地账本：先落盘再回传，断网不丢事实。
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
    profile: mounted === null ? null : mounted.profile,
    providerClient,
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

  // 装配结论必须能被运维与冒烟脚本看见：这一步之后，「按哪份 Profile 起的、
  // 走的是新配置还是本地缓存、有几个工具、每个工具走哪条通道」就都定了，
  // 后面不再回源取配置。
  logger.notice(
    '已按 Profile 挂载：场景=' + settings.scene +
      '，来源=' + (mounted === null ? 'degraded（无 Profile）' : String(mounted.source)) +
      '，稳定段=' + String(mounted === null ? 0 : mounted.profile.stable_sections.length) +
      '，工具=' + String(allowedToolNames.length) +
      '，取数通道=' + providerClient.mode
  )
  if (registered.length > 0) {
    // 逐工具打一行通道归属：排障时「这个工具走的哪条通道」是最先要确认的事，
    // 汇总成一句反而要人去猜。
    logger.notice(
      '工具通道归属：' +
        registered.map((item) => item.name + '→' + item.channel + '（Provider ' + item.providerId + '）').join('、')
    )
  }

  // 场景解析器：规则来自 Profile，缺省场景来自配置，记忆按 agent 分。
  const resolver = createSceneResolver({
    rules: mounted === null ? [] : mounted.profile.intent_rules,
    defaultScene: settings.scene,
    logger
  })

  /**
   * 关停时做最后一次账本回传。
   *
   * 用 ctx.effect 而不是 process.on('exit')：后者不允许异步，退出时才发出去的
   * 请求必然被截断；前者在 DSH 释放插件时给一次 await 的机会。
   */
  if (typeof ctx.effect === 'function') {
    // 返回一个 async disposer：宿主支持 await 时能等到通道真的关完再退出，
    // 不支持时它也是一个合法的无返回 disposer（内部错误都兜住了，不会冒出
    // 未处理的拒绝）。mcp 通道持有子进程，「关不干净」是最容易留下幽灵进程的地方。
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
      // 插件卸载是「这个进程里不会再有任何 CEP 取数」的时刻，留一条没关的子进程
      // 只会变成谁也说不清来源的幽灵进程。
      try {
        await shutdownAllChannels()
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

      // 拒绝进入本步或本回合已被取消：原样返回，不做任何注入。
      if (decision === null || decision === undefined || decision.kind === 'reject') return decision
      if (signal !== undefined && signal !== null && signal.aborted === true) return decision

      const task = extractTaskText(decision.messages)
      if (task !== null && agent !== undefined && agent !== null) tasksByAgent.set(agent, task)

      // 同一 turn 只注入一次：step>1 且本 turn 已注入则跳过。
      if (step > 1 && wasInjected(agent, turn)) return decision

      // 降级态（挂载期拿不到 Profile）：本轮没有场景与口径可下发，不注入任何内容。
      if (mounted === null) return decision

      // 本步没有新用户消息时（例如重试），沿用本 agent 上一次记录的任务。
      const effectiveTask = task === null ? taskFor(agent) : task

      // 场景解析：本地确定性匹配，零网络。
      const resolveStartedAt = highResNow()
      let resolution
      try {
        resolution = resolver.resolve(effectiveTask, agent)
      } catch (error) {
        if (error instanceof SceneUnresolvedError && settings.failOpen === true) {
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
      // 本轮是否用到了过期的口径配置。渲染时要显式告诉模型，
      // 否则它会拿过期口径给出确定语气的原因判断——那是编造。
      let staleThisTurn = false
      let blocked = null

      if (scene !== previousScene) {
        // 切场景：只读本地缓存，绝不在这条路径上发网络请求（R4 的零调用约束）。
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

          // 切换路径同样要判新鲜度：这条分支拿到的是一份可能很久以前缓存的
          // Profile，若不校验 TTL 就当成本轮口径，属于「过期口径静默生效」——
          // 页面上一切正常，只是结论建立在过期定义上，比直接报错更难发现。
          // 因为不能在切换路径发网络请求（零调用约束），这里的选择是「继续用 +
          // 显著告警」，而不是静默使用。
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

      // 只下发「本 Profile 声明了、且确实注册成功」的工具：模型不该看到调不动的工具。
      const turnTools = toolsForTurn(turnProfile, allowedToolNames)
      const manifestId = 'manifest_' + newUlid()
      const buildStartedAt = highResNow()
      // D2：会话内每轮巡检当前 Profile 的新鲜度。
      // Profile 只在挂载期取一次，长会话里 ttl_seconds 若不参与判定，
      // 「超过 TTL 必须刷新」这条要求事实上就不成立（只在离线启动时被用到）。
      // 这里不发网络请求（零调用约束），而是把过期事实告诉模型与运维。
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

      // 账本：成功组装与拦截都要留痕，且先落本地再回传。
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
          manifestId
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
 * 挂载期拉取 Profile，并按失败类型决定降级或抛出。
 *
 * 降级策略（与改造前一致的那条红线，只是判断对象从 resolve 换成了 Profile）：
 *   1. Profile 读不懂（版本不认识、缺必需字段）：拒绝启动，无视 failOpen。
 *      读错字段比读不到更危险，降级继续等于用错误的字段含义解释当前配置。
 *   2. CEP 明确拒绝（403 无 scope、404 无此场景、422 场景不可装载）：不降级
 *      到本地缓存，直接上抛。拿旧缓存冒充当前配置会让口径悄悄过期。
 *   3. CEP 不可达：profile-client 内部已尝试本地缓存；缓存可用就用缓存启动
 *      （并打明显警告，这是核心收益）；缓存也没有才轮到 failOpen。
 * @param {object} profileClient Profile 客户端。
 * @param {object} settings 归一化配置。
 * @param {object} logger 日志门面。
 * @returns {Promise<object|null>} Profile 拉取结果；降级时为 null。
 */
async function mountProfile(profileClient, settings, logger) {
  const stage = '挂载期拉取场景 Profile（场景=' + settings.scene + '）'
  try {
    // 离线回落的告警由 profile-client 打出（含缓存时刻与距今天数），这里不再重复，
    // 否则一次离线启动会在 stderr 里留下两条几乎一样的警告，反而让人以为是两次故障。
    return await profileClient.fetchProfile(settings.scene)
  } catch (error) {
    if (error instanceof ProfileSchemaError) {
      logger.warn(stage + '被拒绝，不允许降级继续：' + describeError(error))
      throw error
    }
    if (error instanceof CepApiError && error.allowContinue !== true) {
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
 * 去重的理由：会话内每轮都会做新鲜度巡检，若每轮都打一条同样的警告，
 * 长会话会被同一句话刷满 stderr，真正的新告警反而被淹没。按「agent + 场景 +
 * 过期窗口」三元组去重：同一个过期窗口内只提醒一次，Profile 刷新后
 * （fetchedAt 变化）会重新提醒，因此不会漏掉真正的状态变化。
 *
 * @param {object} agent Agent 实例，作为记忆键。
 * @param {string} scene 场景名。
 * @param {{ageMs: number|null, ttlSeconds: number}} staleness 新鲜度。
 * @returns {boolean} 是否应打这条告警。
 */
function warnStaleOnce(agent, scene, staleness) {
  if (agent === null || agent === undefined || typeof agent !== 'object') return true
  // 用「已经过期几个 TTL 周期」作为窗口标识：过期程度跨过下一个周期时再提醒一次。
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
 * 不在挂载期猜默认值：缺必填项时立刻抛 TypeError，比让插件带着空 baseUrl 跑起来
 * 更容易定位——空 baseUrl 的失败会伪装成网络错误。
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

  const agentId =
    typeof raw.agentId === 'string' && raw.agentId.trim() !== ''
      ? raw.agentId.trim()
      : 'cep_runtime_agent'

  if (raw.failOpen !== undefined && typeof raw.failOpen !== 'boolean') {
    throw new TypeError('cep-context：failOpen 必须是布尔值。')
  }
  const failOpen = raw.failOpen === undefined ? true : raw.failOpen

  if (raw.cepToolProxy !== undefined && typeof raw.cepToolProxy !== 'boolean') {
    throw new TypeError('cep-context：cepToolProxy 必须是布尔值。')
  }
  const cepToolProxy = raw.cepToolProxy === true

  if (raw.manifestAutoFlush !== undefined && typeof raw.manifestAutoFlush !== 'boolean') {
    throw new TypeError('cep-context：manifestAutoFlush 必须是布尔值。')
  }

  if (
    raw.providerByTool !== undefined &&
    (raw.providerByTool === null || typeof raw.providerByTool !== 'object' || Array.isArray(raw.providerByTool))
  ) {
    throw new TypeError('cep-context：providerByTool 必须是对象（工具名到 Provider 标识）。')
  }

  const cepClient = raw.providerByTool === undefined || raw.providerByTool === null ? {} : raw.providerByTool

  return {
    cepBaseUrl: cepBaseUrl.trim(),
    principal: principal.trim(),
    scopes,
    sceneHint,
    scene: sceneHint === null ? DEFAULT_SCENE : sceneHint,
    agentId,
    failOpen,
    cepHome: typeof raw.cepHome === 'string' ? raw.cepHome : null,
    cepToolProxy,
    providerByTool: cepClient,
    tokenTtlSeconds: Number.isFinite(raw.tokenTtlSeconds) ? raw.tokenTtlSeconds : undefined,
    httpTimeoutMs: Number.isFinite(raw.httpTimeoutMs) ? raw.httpTimeoutMs : 15000,
    // mcp/cli 通道的单次调用上限：MCP 要算上冷启动握手，CLI 常带网络往返，
    // 两者都比纯 HTTP 请求更容易超时，因此单独一个配置项而不是复用 httpTimeoutMs。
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
 * DSH 的 dsh-app-boot 只给 ctx.logger 装了一个把 warn/error 收进「启动诊断缓冲」
 * 的 exporter，只有在启动失败抛 StartupError 时才会把它渲染出来；正常运行期间
 * 这些日志不落任何可见通道。本 profile 是 stdio JSON-RPC 服务，如果降级信息只进
 * 那个缓冲，运维在启动日志里看不到「CEP 未连接」或「正在用缓存 Profile」——
 * 等于静默降级。因此 warn 走双通道：结构化收集（ctx.logger）加 stderr（运维可见）。
 *
 * info 只走 ctx.logger：它描述正常装配过程，不该污染服务的 stderr。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @returns {{info: (text: string) => void, warn: (text: string) => void}} 日志门面。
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
      const message = String(text)
      if (!call('info', message)) return
    },
    warn: (text) => {
      const message = String(text)
      call('warn', message)
      write('warn', message)
    },
    /**
     * 只写 stderr 的「装配结论」通道。
     *
     * 【为什么要单独一个通道】
     * ctx.logger 的 info 在正常运行期会被 dsh-app-boot 收进启动诊断缓冲，只有启动
     * 失败时才渲染出来——也就是「不落任何可见通道」。而「这一次是按哪份 Profile
     * 挂载的、走的是新配置还是旧缓存」恰恰是运维与冒烟脚本必须看见的结论。
     * 因此这类结论走 notice：结构化日志照常收一份，同时直接写 stderr。
     * 它写的是 info 级内容（正常装配），不该和 warn 混在一起被当成故障。
     */
    notice: (text) => {
      const message = String(text)
      call('info', message)
      write('info', message)
    }
  }
}

/**
 * 把错误翻译成一句可读的原因，日志与异常文案共用。
 * @param {unknown} error 任意抛出物。
 * @returns {string} 原因描述。
 */
/**
 * 把毫秒年龄渲染成人能读的时间量。
 *
 * 刻意不引入 dayjs 之类的依赖：只有这一个用途，手写三档足够，
 * 而且「多久以前」的精度到分钟即可，多一档反而更难读。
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
 * Date.now 会把它们全部压成 0，账本里就有一组永远为 0 的耗时字段。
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
 * 注册 CEP 稳定段（C2：只注册 stable，不碰业务数据）。
 * @param {object} ctx 插件上下文。
 * @param {object} profile Profile 产物。
 * @param {object} logger 日志门面。
 * @returns {void}
 */
function registerStableSections(ctx, profile, logger) {
  const stable = profile === null || profile === undefined ? undefined : profile.stable_sections
  if (!Array.isArray(stable) || stable.length === 0) {
    logger.warn('Profile 的稳定段为空：本次没有角色约束，模型将按通用行为作答。')
    return
  }

  let registered = 0
  for (const section of stable) {
    if (section === null || typeof section !== 'object') continue
    const sectionName = typeof section.section === 'string' && section.section !== '' ? section.section : null
    const content = typeof section.content === 'string' ? section.content : null
    if (sectionName === null || content === null || content.trim() === '') {
      logger.warn('跳过了一个字段不完整的稳定段：section 与 content 都必须是字符串。')
      continue
    }
    ctx.systemPrompt.section({ name: sectionName, order: SECTION_ORDER, text: content })
    registered += 1
  }
  logger.info('已注册 ' + String(registered) + ' 条 Profile 稳定段。')
}

/**
 * 注册「CEP 未连接」占位段。
 *
 * 目的不是让提示词好看，而是让模型知道这次没有场景约束——否则它会用常识伪装
 * 成场景知识，产出一份看起来正常、实际不可审计的结论。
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
 * 把 Profile 声明的工具注册为原生 DSH 工具（全局一次）。
 *
 * 约束来源换成 Profile.tools[].constraints：这是本次改造的关键收益之一——
 * 口径由编译产物固化下发（含 measure 与 definition_version），不再靠每轮任务
 * 文本命中指标名来倒推，因此第二轮 definition_version 静默丢失的缺陷不会复发。
 *
 * 【通道在这里只做「判定与归类」，不在这里分发】
 * 每个工具按 Profile 声明的 channel 归类，但真正怎么接 Provider 是 provider-client
 * 的职责。这样做的原因是注册期与执行期的关注点不同：注册期要回答「这个工具该不该
 * 出现在模型面前」（skill 通道就不该），执行期要回答「这一次怎么把数据取回来」。
 * 把两者混在一起会让注册代码长出网络与进程管理，而注册发生在挂载期，那里出错
 * 会让整个 profile 起不来。
 *
 * 表外工具名只记 warning 不报错：CEP 新增工具是正常演进，Runtime 不该因此崩，
 * 但也不能悄悄丢掉——否则模型会以为「没有这个能力」而不是「Runtime 还没接」。
 * @param {object} ctx 插件上下文。
 * @param {object} input profile、providerClient、logger。
 * @returns {{name: string, purpose: string, providerId: string, channel: string, constraints: object}[]} 已注册工具清单。
 */
function registerCepTools(ctx, input) {
  const profile = input.profile
  if (profile === null || profile === undefined || !Array.isArray(profile.tools)) {
    return []
  }

  const logger = input.logger
  const providers = Array.isArray(profile.providers) ? profile.providers : []
  const registered = []
  for (const spec of profile.tools) {
    if (spec === null || typeof spec !== 'object') continue
    const toolName = typeof spec.name === 'string' ? spec.name : ''
    const purpose = PURPOSE_BY_TOOL[toolName]
    if (purpose === undefined) {
      logger.warn('跳过用途表外的 CEP 工具 ' + JSON.stringify(toolName) + '：请先在 PURPOSE_BY_TOOL 里登记用途。')
      continue
    }

    const scope =
      spec.authz !== null && typeof spec.authz === 'object' && typeof spec.authz.scope === 'string'
        ? spec.authz.scope
        : undefined

    let providerId
    try {
      providerId = input.providerClient.resolveProviderId({ toolName, purpose, scope })
    } catch (error) {
      logger.warn('跳过无法确定 Provider 的 CEP 工具 ' + JSON.stringify(toolName) + '：' + describeError(error))
      continue
    }

    // 通道判定：认不出通道名就跳过并说明原因，而不是退回 http。
    // 退回 http 会让一个本该走 mcp 的工具悄悄经 CEP 取数——调用链对不上，
    // 而日志里一切正常，这是最难查的一类「降级」。
    let channel
    try {
      channel = input.providerClient.resolveChannel({ channel: spec.channel })
    } catch (error) {
      if (error instanceof ChannelConfigError) {
        logger.warn('跳过通道无法识别的 CEP 工具 ' + JSON.stringify(toolName) + '：' + describeError(error))
        continue
      }
      throw error
    }

    if (channel === 'skill') {
      // Skill 通道不取数：它的正文已经在挂载期作为稳定段注入。
      // 注册成工具会让模型以为「可以调它取数据」，而调用必然失败——
      // 那比不提供这个工具更糟，因为它会浪费一次回合并给出误导性失败。
      logger.warn(
        '跳过 Skill 通道的工具 ' + JSON.stringify(toolName) + '：' +
          '该通道只提供行为指引（已作为稳定段注入），不提供取数；' +
          '如果它确实需要取数，应在 Profile 里改用 mcp 或 cli 通道。'
      )
      continue
    }

    try {
      ctx.tools.register(
        buildToolDefinition({
          spec,
          purpose,
          toolName,
          scope,
          providerId,
          channel,
          providers,
          providerClient: input.providerClient,
          logger,
          fallbackScene: input.fallbackScene
        })
      )
      registered.push({ name: toolName, purpose, providerId, channel, constraints: spec.constraints })
    } catch (error) {
      logger.warn('注册 CEP 工具 ' + toolName + ' 失败：' + describeError(error))
    }
  }
  if (registered.length > 0) {
    logger.info(
      '已注册 CEP 工具：' +
        registered
          .map((item) => item.name + '（Provider ' + item.providerId + '，通道 ' + item.channel + '）')
          .join('、')
    )
  }
  return registered
}

/**
 * 构造一个 CEP 工具定义。
 *
 * 工具执行时才按需取数（C2）：execute 里直连 POST /v1/providers/{id}/read，
 * 把片段拼成文本返回，每条带 source_uri 便于模型引用。执行失败原样抛出，
 * 让模型看到「取数失败」，而不是拿到一段编造的空白结论。
 * @param {object} input spec、purpose、toolName、scope、providerId、工具注册入参。
 * @returns {object} ToolDefinition。
 */
function buildToolDefinition(input) {
  const spec = input.spec
  const purpose = input.purpose
  const toolName = input.toolName
  const label = PURPOSE_LABELS[purpose] === undefined ? purpose : PURPOSE_LABELS[purpose]
  const description =
    typeof spec.description === 'string' && spec.description.trim() !== ''
      ? spec.description
      : '按需检索 CEP 的' + label + '。返回的片段带来源，引用时标注来源。'
  const constraints = normalizeConstraints(spec.constraints)
  const logger = input.logger
  const providerClient = input.providerClient
  const fallbackScene = input.fallbackScene
  const channel = input.channel === undefined ? 'http' : input.channel
  const channelConfig = spec.channel_config
  const providers = input.providers

  return {
    name: toolName,
    description,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }]
    },
    async execute(args, exec) {
      const agent = exec === undefined || exec === null ? undefined : exec.agent
      const task = taskFor(agent)
      // 场景取该 agent 当前生效的场景：账本与凭证都对同一场景。
      // mcp/cli 通道不使用它，但 http 通道的凭证按场景绑定，因此一律传下去。
      const scene = activeSceneOf(agent, fallbackScene)
      const result = await providerClient.read({
        toolName,
        purpose,
        constraints: constraints === null ? undefined : constraints,
        // 场景级默认参数：Spec 的 rendering.tool_arguments 经 Profile 下发，
        // 用来补齐本场景恒定的必填参数（本体查询的 domain、知识库检索的 query 模板）。
        // 不传的话，MCP 工具的必填参数无人补，调用会直接抛缺参——
        // 工具在清单里看着可用，实际一个都调不动。
        argumentDefaults: spec.argument_defaults,
        task,
        scene,
        scope: input.scope,
        providerId: input.providerId,
        channel,
        channelConfig,
        providers
      })
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        logger.warn('CEP 工具 ' + toolName + ' 返回告警：' + result.warnings.join('；'))
      }
      // 走非 http 通道时把「接的是谁」记一行：排障时最先要确认的就是这条链。
      if (result.channel !== 'direct' && result.channel !== 'proxy') {
        const diag = result.diagnostics === undefined ? {} : result.diagnostics
        logger.info(
          'CEP 工具 ' + toolName + ' 经 ' + String(result.channel) + ' 通道取数：' +
            'Provider=' + String(result.providerId) +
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
 * 从 Profile.providers[] 里取 skill 通道的正文，注入稳定段。
 *
 * 【为什么 Skill 不是工具】
 * Skill 讲的是一套做法（先取什么、口径怎么带、结论怎么拆），它每轮都要在上下文里
 * 才能起作用；做成工具则意味着「模型得先想到去调它」，而它恰恰是用来告诉模型
 * 「该想什么」的——两者互为前提，做成工具就永远调不到。
 * 取数能力由 mcp/cli 通道提供，Skill 只提供行为指引，这个分工写在这里是为了让
 * 后来的人不必再去猜「为什么这个 Provider 没有工具」。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} profile Profile 产物。
 * @param {object} logger 日志门面。
 * @returns {{injected: object[], failed: object[]}} 注入结果（供装配结论使用）。
 */
function registerSkillSections(ctx, profile, logger) {
  const result = injectSkills(profile, { logger })
  for (const item of result.injected) {
    ctx.systemPrompt.section({
      name: item.sectionName,
      order: SKILL_SECTION_ORDER,
      text: item.text
    })
    logger.info(
      '已注入 Skill 行为指引到稳定段：' + item.sectionName +
        '（Provider ' + String(item.providerId) + '，来源 ' + item.path + '）'
    )
  }
  if (result.failed.length > 0) {
    logger.warn(
      '有 ' + String(result.failed.length) + ' 个 Skill 通道注入失败，已跳过它们的稳定段：' +
        '模型将缺少这些方法论指引，但取数工具与口径约束不受影响。'
    )
  }
  return result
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
 * @param {object|undefined} agent 调用的 agent，可能缺省（非 agent 调用方）。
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
 * 取本轮实际要下发的工具清单：Profile 声明的工具与已注册工具的并集取交集。
 *
 * 为什么要取交集：切场景后新 Profile 可能声明了挂载期没有注册的工具，模型若看到
 * 它就会去调用一个不存在的工具；反过来挂载期注册了但新 Profile 不声明的工具，
 * 属于该场景不需要的能力，也不该继续下发。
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
 * @param {object} result Provider 直读的返回。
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
    // 告警要转述给模型：取数过程降级了，结论的把握程度必须跟着降，
    // 只写进日志会让模型误以为这是一次干净的结果。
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
 * C2：这里只出现 turn_template 与约束，绝不出现片段内容——片段只在模型调用工具
 * 时才进入上下文，保证每条业务知识都可追溯到一次工具调用。
 * 措辞沿用改造前的格式（manifest_id、场景、工具行、引用要求），让既有排障经验
 * 与日志检索方式继续有效。
 * @param {object} input manifestId、scene、profile、tools、blocked。
 * @returns {string} 注入文本。
 */
function renderTurnContextText(input) {
  const lines = []
  lines.push('[CEP 回合上下文] manifest_id：' + String(input.manifestId))

  if (typeof input.scene === 'string' && input.scene !== '') {
    lines.push('场景：' + input.scene)
  }

  // 口径可能过期这件事必须让模型看到，不能只写进 stderr：
  // 运维看日志，模型看上下文。只告警运维而让模型照常输出确定结论，
  // 等于让一段已知不可靠的口径继续产出「有引用支撑」的假象。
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
      const purpose = PURPOSE_BY_TOOL[spec.name]
      const label = purpose === undefined ? '用途未登记' : PURPOSE_LABELS[purpose]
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
 * 【为什么空约束不能写成「约束：（无）」】
 * 「（无）」读起来像「本工具本来就不需要口径约束」，而这里实际的语义是「这一轮
 * 没有把口径下发下来」——空约束是缺陷，没有约束是事实，两者对模型的影响完全
 * 不同：前者必须提醒模型这次取数没有口径保护（例如指标口径版本丢了，可能命中
 * 旧口径），后者才可以按无约束正常处理。渲染上把两者混成一句，模型就会把一次
 * 真实的缺陷当成设计如此，于是心安理得地拿旧口径数据下结论。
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
 * 不能直接取最后一条 user 消息：pre-step 是 waterfall，其他插件（例如
 * dsh-time-context）会在 next() 之后往尾部追加自己的 snapshot 消息，那不是我
 * 们的任务原文。因此优先取 source.kind 为 user 的消息，必要时回退到
 * 「非 snapshot 注入」的最后一条。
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
    const text = messageText(message)
    if (text === null) continue
    if (fallback === null) fallback = text
    if (isUserAuthored(message)) return text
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
 * 提取消息里的纯文本内容。
 * @param {object} message 消息。
 * @returns {string|null} 文本；没有文本块时为 null。
 */
function messageText(message) {
  const content = message.content
  if (typeof content === 'string') return content.trim() === '' ? null : content
  if (!Array.isArray(content)) return null
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  const joined = parts.join('\n').trim()
  return joined === '' ? null : joined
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
 * 取 createUserMessage。
 *
 * 依次尝试：bare specifier（装了依赖时可用）→ DSH 安装目录里的 dsh-llm →
 * 等价的本地实现。本地实现与 dsh-llm 的 createUserMessage 逐字段一致：
 * role 固定 user、id 用随机 uuid、结构化克隆后深冻结。
 * @param {object} logger 日志门面。
 * @returns {Promise<(input: object) => object>} 消息工厂。
 */
async function loadCreateUserMessage(logger) {
  const candidates = ['@deepseek-ai/dsh-llm']

  // DSH_INSTALL_DIR 指向 .../@deepseek-ai/dsh，同级包在它的父目录下。两种常见布局
  // 都试一遍：直接把 dsh 包根当参数（同级包）和把带 node_modules 的目录当参数。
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
