/**
 * Skill 通道（channels/skill）：只提供行为指引，不提供取数。
 *
 * 【这个区分必须写死，否则后人一定会误用】
 * MCP 与 CLI 是「取数通道」：调用一次，换回一批带出处的证据片段。Skill 不是。
 * Skill 是一份写给模型看的方法论文档（什么时候用哪个工具、口径怎么带、结论怎么
 * 拆成证据与假设），它本身不含任何业务数据，也不接受一次「取数请求」。
 *
 * 把 Skill 当成取数接口会踩三个坑：
 *   1. 结构错位：Skill 没有「输入参数」的概念，硬造一个 invoke 只能返回一段
 *      散文，下游拿它当证据片段用，出处就断了；
 *   2. 语义错位：一段方法论的正文被当成「这个场景的事实」，模型会把
 *      「应该从指标平台取数」读成「指标数据就是这个」；
 *   3. 预算错位：Skill 正文属于稳定段，每轮都在上下文里；它一旦被当成工具结果，
 *      每调一次就重复注入一遍，预算与噪声一起翻倍。
 *
 * 因此本通道的交付物是两个方向明确的东西：
 *   inject()：挂载期读一次 SKILL.md 正文，交给宿主注入稳定段（行为指引）；
 *   invoke()：一律明确报错，并指出该能力应该走同 Provider 的其它通道，
 *             或说明「该能力只提供行为指引，不提供取数」。
 *
 * 【为什么正文不做摘要、不做截断】
 * 按本仓库的架构约束，预算裁剪是 CEP 编译 Profile 时的职责，运行时不在本地
 * 估算 token、也不替 CEP 做裁剪。在这里悄悄截断会让「模型没按 Skill 办事」
 * 变成一句无法复现的谜——因为没人知道它到底看到的是哪一段。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录，用于推导仓库根（禁止写死绝对路径）。 */
const CHANNELS_DIR = dirname(fileURLToPath(import.meta.url))

/** root_hint 到目录的映射，与其它通道同一套口径。 */
const ROOT_HINTS = Object.freeze({
  cep: join(CHANNELS_DIR, '..', '..', '..'),
  cep_code: join(CHANNELS_DIR, '..', '..', '..'),
  runtime: join(CHANNELS_DIR, '..', '..')
})

/** 注入稳定段时的默认段名前缀。 */
const SECTION_PREFIX = 'context:skill:'

/** Skill 通道错误基类。 */
export class SkillChannelError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'SkillChannelError'
    this.channel = 'skill'
    this.details = details === undefined ? {} : details
  }
}

/** 配置类失败：路径为空、root_hint 不认识。 */
export class SkillConfigError extends SkillChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'SkillConfigError'
  }
}

/** 读取类失败：SKILL.md 不存在或读不了。 */
export class SkillReadError extends SkillChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'SkillReadError'
  }
}

/**
 * Skill 被当成取数通道调用时的错误。
 *
 * 刻意单独一个类型：上层要能识别「这不是通道坏了，而是用错了通道」。
 * 若与普通取数失败混在一起，运维会去查 Provider 是否可达，方向全错。
 */
export class SkillNotInvocableError extends SkillChannelError {
  constructor(message, details) {
    super(message, details)
    this.name = 'SkillNotInvocableError'
  }
}

/** 判断一个值是不是「非空字符串」。 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 解析 root_hint 到绝对目录。
 * @param {string|null} hint Profile 声明的根提示。
 * @param {string|null} override 调用方显式指定的根。
 * @returns {string} 绝对目录。
 * @throws {SkillConfigError} 提示不认识时抛出。
 */
export function resolveRoot(hint, override) {
  if (isNonEmptyString(override)) return override
  const key = typeof hint === 'string' ? hint.trim() : ''
  if (key === '') return ROOT_HINTS.cep
  if (Object.hasOwn(ROOT_HINTS, key)) return ROOT_HINTS[key]
  throw new SkillConfigError(
    'Skill 通道不认识 root_hint ' + JSON.stringify(key) + '：' +
      '可用的取值是 ' + Object.keys(ROOT_HINTS).join('、') + '。'
  )
}

/**
 * 去掉 Markdown 文档开头的 YAML frontmatter。
 *
 * frontmatter 里的 name 与 description 是给技能加载器做路由用的元数据，
 * 不是给模型的指引正文。把它一起注入，模型会把 description 里那句「当用户…
 * 时使用本技能」当成对自己的指令重复执行一遍，反而干扰主提示词。
 *
 * @param {string} text 文件全文。
 * @returns {string} 去掉 frontmatter 后的正文。
 */
export function stripFrontmatter(text) {
  const source = typeof text === 'string' ? text : ''
  if (!source.startsWith('---')) return source
  const firstLineEnd = source.indexOf('\n')
  if (firstLineEnd === -1) return source
  const closing = source.indexOf('\n---', firstLineEnd)
  if (closing === -1) return source
  const afterClosing = source.indexOf('\n', closing + 1)
  if (afterClosing === -1) return ''
  return source.slice(afterClosing + 1)
}

/**
 * 读一份 SKILL.md 的正文。
 *
 * @param {string} path 绝对路径。
 * @returns {{text: string, path: string, bytes: number}} 正文与元信息。
 * @throws {SkillReadError} 文件读不了时抛出。
 */
export function readSkillBody(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new SkillReadError(
      'Skill 通道读取技能正文失败：' + path + '。原因：' + reason + '。' +
        '技能正文是挂载期要注入稳定段的行为指引，缺了它模型就没有方法论可依。' +
        '请确认 Profile.providers[].channel_config.path 是否指向真实存在的 SKILL.md。',
      { path }
    )
  }
  const text = stripFrontmatter(raw).trim()
  return { text, path, bytes: Buffer.byteLength(raw, 'utf8') }
}

/**
 * 创建 Skill 通道。
 *
 * 参数:
 *   options.channelConfig: Profile 下发的接入描述（path 或 name）。
 *   options.logger: 日志门面。
 *   options.rootOverride: 显式指定 root_hint 解析结果（测试用）。
 *   options.providerId: 该技能所属 Provider 标识，用于段名与报错。
 *   options.otherChannels: 同一 Provider 上可用的其它通道名，报错时给出可执行方向。
 *
 * 返回:
 *   { inject(), invoke(), describe(), path }。
 */
export function create(options) {
  const settings = options === null || options === undefined ? {} : options
  const config = settings.channelConfig === null || settings.channelConfig === undefined
    ? {}
    : settings.channelConfig
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new SkillConfigError('Skill 通道的 channel_config 必须是对象。')
  }

  const root = resolveRoot(config.root_hint, settings.rootOverride)
  const declaredPath = typeof config.path === 'string' ? config.path.trim() : ''
  if (declaredPath === '') {
    throw new SkillConfigError(
      'Skill 通道需要 channel_config.path（指向 SKILL.md 的路径），当前为空。' +
        'Skill 通道不取数，它唯一的交付物就是这份文档的正文。'
    )
  }
  const path = isAbsolute(declaredPath) ? declaredPath : join(root, declaredPath)

  const providerId = isNonEmptyString(settings.providerId) ? settings.providerId.trim() : null
  const skillName = isNonEmptyString(config.name) ? config.name.trim() : basename(dirname(path))
  const sectionName = SECTION_PREFIX + (providerId === null ? skillName : providerId)
  const otherChannels = Array.isArray(settings.otherChannels)
    ? settings.otherChannels.filter((item) => typeof item === 'string' && item !== 'skill')
    : []

  const describe = () => ({
    channel: 'skill',
    providerId,
    name: skillName,
    path,
    section: sectionName,
    invocable: false
  })

  return {
    /**
     * 交付本技能的行为指引正文。
     *
     * 调用时机是挂载期（一次性），拿到后注入稳定段。同一份技能反复 inject 没有
     * 意义，因此这里是同步读盘、不做缓存——它本来就不在热路径上。
     *
     * @returns {{sectionName: string, section: string, text: string, path: string, bytes: number, providerId: string|null}} 注入内容。
     */
    inject() {
      const body = readSkillBody(path)
      if (body.text === '') {
        throw new SkillReadError(
          'Skill 通道读到的技能正文为空（只剩 frontmatter 或全是空白）：' + path + '。' +
            '注入一段空的稳定段等于告诉模型「这里本来就没有指引」，比不注入更误导。',
          { path }
        )
      }
      return {
        sectionName,
        section: sectionName,
        text: body.text,
        path,
        bytes: body.bytes,
        providerId
      }
    },

    /**
     * Skill 通道不提供取数。任何调用都明确报错。
     *
     * 报错信息给出两条可执行方向，而不是只说一句「不支持」：
     *   1. 该能力其实是同 Provider 的其它通道提供的（Profile 里已声明的通道名）；
     *   2. 该 Provider 本来就只有行为指引，没有数据接口。
     *
     * @param {string} toolName 被调用的工具名。
     * @returns {never} 总是抛出。
     * @throws {SkillNotInvocableError} 总是。
     */
    invoke(toolName) {
      const name = isNonEmptyString(toolName) ? toolName.trim() : '(未命名工具)'
      const fallback = otherChannels.length === 0
        ? '该 Provider 没有声明其它通道，说明它只提供行为指引，不提供取数。'
        : '请改用同一 Provider 的其它通道：' + otherChannels.join('、') + '。'
      throw new SkillNotInvocableError(
        '工具 ' + JSON.stringify(name) + ' 属于 Skill 通道：该能力只提供行为指引，不提供取数。' +
          'Skill 的正文已经作为稳定段注入，模型应当按它指引的步骤去调用取数通道，' +
          '而不是把这份方法论当成业务数据来引用。' + fallback,
        { toolName: name, providerId, otherChannels }
      )
    },

    describe,
    path,
    get sectionName() {
      return sectionName
    }
  }
}

/**
 * 挂载期把 Profile 里所有 skill 通道的正文收集起来。
 *
 * 【为什么缺文件只告警不拦挂载】
 * 一份 SKILL.md 缺失说明这份 Profile 不完整，但它不该让整个运行时起不来：
 * 稳定段的角色约束与工具集仍然可用，模型仍能按 constraints 取数，只是少了
 * 方法论指引。拦挂载的后果是「一个文档文件让整套能力归零」，明显不成比例。
 * 因此这里返回时把失败项也带上，由调用方决定怎么告警——但绝不让它静默消失。
 *
 * @param {object} profile Profile 产物。
 * @param {object} options logger、rootOverride、env。
 * @returns {{injected: object[], failed: object[]}} 注入清单与失败清单。
 */
export function injectSkills(profile, options) {
  const settings = options === null || options === undefined ? {} : options
  const logger = settings.logger === undefined || settings.logger === null ? null : settings.logger
  const providers = profile !== null && profile !== undefined && Array.isArray(profile.providers)
    ? profile.providers
    : []

  const injected = []
  const failed = []

  // 同一 Provider 的其它通道名，用于报错时给出可执行方向。
  const channelsByProvider = new Map()
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    const providerId = typeof provider.provider_id === 'string' ? provider.provider_id : ''
    if (providerId === '') continue
    const existing = channelsByProvider.get(providerId)
    if (!Array.isArray(existing)) channelsByProvider.set(providerId, [])
    const list = channelsByProvider.get(providerId)
    if (typeof provider.channel === 'string' && !list.includes(provider.channel)) {
      list.push(provider.channel)
    }
  }

  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    if (provider.channel !== 'skill') continue
    const providerId = typeof provider.provider_id === 'string' ? provider.provider_id : ''
    try {
      const channel = create({
        channelConfig: provider.channel_config,
        logger,
        rootOverride: settings.rootOverride,
        providerId,
        otherChannels: channelsByProvider.get(providerId)
      })
      const content = channel.inject()
      injected.push(content)
      if (logger !== null) {
        logger.info(
          'Skill 通道已注入行为指引：Provider=' + providerId +
            '，技能=' + content.sectionName +
            '，正文 ' + String(content.text.length) + ' 字符（来源 ' + content.path + '）'
        )
      }
    } catch (error) {
      const reason = error instanceof Error ? error.name + '：' + error.message : String(error)
      failed.push({ providerId, error, reason })
      if (logger !== null) {
        logger.warn('Skill 通道注入失败，已跳过该技能的稳定段：Provider=' + providerId + '，' + reason)
      }
    }
  }

  return { injected, failed }
}
